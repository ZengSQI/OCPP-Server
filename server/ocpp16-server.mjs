import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { WebSocketServer } from 'ws';

const OCPP_16_SUBPROTOCOL = 'ocpp1.6';

const MESSAGE_TYPE = {
  CALL: 2,
  CALLRESULT: 3,
  CALLERROR: 4,
};

const ERROR_CODE = {
  FORMATION_VIOLATION: 'FormationViolation',
  PROTOCOL_ERROR: 'ProtocolError',
  NOT_SUPPORTED: 'NotSupported',
};

const port = Number(process.env.OCPP_PORT ?? 9220);
const host = process.env.OCPP_HOST ?? '0.0.0.0';
const MAX_RECENT_EVENTS = Number(process.env.OCPP_RECENT_EVENTS ?? 600);
const WS_OPEN_STATE = 1;
const DASHBOARD_SUBPROTOCOL = 'ocpp-debug.v1';
const DASHBOARD_PATH = '/dashboard';

const transactions = new Map();
const callQueues = new WeakMap();
const socketStates = new WeakMap();
const cpConnections = new Map();
const recentEvents = [];
const meterValueSnapshot = new Map();
const statusByCp = new Map();
const dashboardClients = new Set();
let txCounter = 1;

/**
 * 取得目前時間的 ISO 8601 字串。
 */
function nowIso() {
  return new Date().toISOString();
}

/**
 * 以統一格式輸出 debug log，方便 console 追蹤。
 * @param {'INFO'|'WARN'|'ERROR'|'DEBUG'} level Log 等級
 * @param {string} message Log 主訊息
 * @param {Record<string, unknown>} meta 額外資訊
 */
function log(level, message, meta = {}) {
  const normalizedMeta = JSON.parse(
    JSON.stringify(meta, (key, value) => {
      if (typeof value === 'bigint') {
        return value.toString();
      }
      if (typeof value === 'string' && value.length > 4000) {
        return `${value.slice(0, 4000)}...(truncated ${value.length - 4000} chars)`;
      }
      if (value instanceof Error) {
        return {
          name: value.name,
          message: value.message,
          stack: value.stack,
        };
      }
      return value;
    })
  );
  const time = nowIso();

  recentEvents.push({ time, level, message, meta: normalizedMeta });
  if (recentEvents.length > MAX_RECENT_EVENTS) {
    recentEvents.shift();
  }

  broadcastDashboard({
    type: 'log',
    entry: { time, level, message, meta: normalizedMeta },
  });

  if (Object.keys(meta).length === 0) {
    console.log(`[${time}] [${level}] ${message}`);
    return;
  }

  console.log(`[${time}] [${level}] ${message}`);
  console.log(JSON.stringify(normalizedMeta, null, 2));
}

/**
 * 取得 socket 對應的 charge point label。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @returns {string} charge point label
 */
function getSocketLabel(socket) {
  const state = socketStates.get(socket);
  return state?.chargePointId ?? 'unknown-cp';
}

/**
 * 判斷 socket 是否為可用連線。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @returns {boolean}
 */
function isSocketOpen(socket) {
  return socket.readyState === WS_OPEN_STATE;
}

/**
 * 註冊 charge point 連線到索引。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {string} chargePointId CP ID
 */
function registerConnection(socket, chargePointId) {
  if (!cpConnections.has(chargePointId)) {
    cpConnections.set(chargePointId, new Set());
  }
  cpConnections.get(chargePointId).add(socket);
}

/**
 * 自連線索引移除 charge point 連線。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {string} chargePointId CP ID
 */
function unregisterConnection(socket, chargePointId) {
  const set = cpConnections.get(chargePointId);
  if (!set) return;
  set.delete(socket);
  if (set.size === 0) {
    cpConnections.delete(chargePointId);
  }
}

/**
 * 取得指定 CP 的可用 socket（預設取第一條）。
 * @param {string} chargePointId CP ID
 * @returns {import('ws').WebSocket | null}
 */
function getOpenSocketByChargePointId(chargePointId) {
  const set = cpConnections.get(chargePointId);
  if (!set || set.size === 0) return null;

  for (const socket of set.values()) {
    if (isSocketOpen(socket)) {
      return socket;
    }
    set.delete(socket);
  }

  if (set.size === 0) {
    cpConnections.delete(chargePointId);
  }
  return null;
}

/**
 * 回傳 JSON response。
 * @param {import('node:http').ServerResponse} res HTTP response
 * @param {number} statusCode HTTP status
 * @param {unknown} payload JSON payload
 */
function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/**
 * 取得目前 CP 連線摘要（供 dashboard 推送）。
 * @returns {Array<{chargePointId: string, connectionCount: number, connections: Array<{connectionId: string, protocol: string, connectedAt: string, remoteAddress: string}>}>}
 */
function getCpSnapshot() {
  const cps = [];
  for (const [chargePointId, sockets] of cpConnections.entries()) {
    const connections = [];
    for (const socket of sockets.values()) {
      if (!isSocketOpen(socket)) {
        sockets.delete(socket);
        continue;
      }
      const state = socketStates.get(socket);
      if (!state) continue;
      connections.push({
        connectionId: state.connectionId,
        protocol: state.protocol || 'none',
        connectedAt: state.connectedAt,
        remoteAddress: state.remoteAddress,
      });
    }

    if (sockets.size === 0) {
      cpConnections.delete(chargePointId);
    }

    if (connections.length > 0) {
      const statusMap = statusByCp.get(chargePointId);
      const connectorStatuses = statusMap
        ? Array.from(statusMap.values()).sort((a, b) => a.connectorId - b.connectorId)
        : [];

      let currentStatus = null;
      for (const item of connectorStatuses) {
        if (!currentStatus || String(item.timestamp) > String(currentStatus.timestamp)) {
          currentStatus = item;
        }
      }

      cps.push({
        chargePointId,
        connectionCount: connections.length,
        connections,
        connectorStatuses,
        currentStatus,
      });
    }
  }
  return cps;
}

/**
 * 取得目前 meter values 快照（供 dashboard 推送）。
 * @returns {Array<unknown>}
 */
function getMeterSnapshot() {
  return Array.from(meterValueSnapshot.values()).sort((a, b) => {
    if (a.chargePointId !== b.chargePointId) {
      return a.chargePointId.localeCompare(b.chargePointId);
    }
    return a.connectorId - b.connectorId;
  });
}

/**
 * 對所有 dashboard clients 廣播事件。
 * @param {Record<string, unknown>} eventPayload 事件內容
 */
function broadcastDashboard(eventPayload) {
  const encoded = JSON.stringify(eventPayload);
  for (const client of dashboardClients.values()) {
    if (!isSocketOpen(client)) {
      dashboardClients.delete(client);
      continue;
    }
    client.send(encoded);
  }
}

/**
 * 推送目前狀態到 dashboard clients。
 * @param {string} reason 觸發原因
 */
function publishState(reason) {
  broadcastDashboard({
    type: 'state',
    time: nowIso(),
    reason,
    cpCount: cpConnections.size,
    cps: getCpSnapshot(),
    meters: getMeterSnapshot(),
  });
}

/**
 * 回傳 dashboard 專用訊息給單一 client。
 * @param {import('ws').WebSocket} socket dashboard client
 * @param {Record<string, unknown>} payload 訊息內容
 */
function sendDashboardMessage(socket, payload) {
  if (!isSocketOpen(socket)) return;
  socket.send(JSON.stringify(payload));
}

/**
 * 將 connectorId 轉成安全整數。
 * @param {unknown} rawConnectorId 原始 connectorId
 * @returns {number}
 */
function normalizeConnectorId(rawConnectorId) {
  if (typeof rawConnectorId === 'number' && Number.isFinite(rawConnectorId)) {
    return Math.trunc(rawConnectorId);
  }
  if (typeof rawConnectorId === 'string' && rawConnectorId.trim() !== '') {
    const n = Number(rawConnectorId);
    if (Number.isFinite(n)) {
      return Math.trunc(n);
    }
  }
  return 0;
}

/**
 * 將 MeterValues payload 轉成儀表板可讀的摘要資料。
 * @param {string} chargePointId CP ID
 * @param {Record<string, unknown>} payload MeterValues payload
 */
function updateMeterValueSnapshot(chargePointId, payload) {
  const connectorId = normalizeConnectorId(payload.connectorId);
  const meterValueList = Array.isArray(payload.meterValue) ? payload.meterValue : [];
  const latest = meterValueList[meterValueList.length - 1];

  if (!latest || typeof latest !== 'object' || latest == null) {
    return;
  }

  const latestTimestamp =
    typeof latest.timestamp === 'string' ? latest.timestamp : nowIso();
  const sampledValue = Array.isArray(latest.sampledValue) ? latest.sampledValue : [];

  const parsedSamples = sampledValue
    .filter((item) => typeof item === 'object' && item != null)
    .map((item) => {
      const sample = item;
      return {
        value: typeof sample.value === 'string' ? sample.value : String(sample.value ?? ''),
        measurand:
          typeof sample.measurand === 'string'
            ? sample.measurand
            : 'Energy.Active.Import.Register',
        unit: typeof sample.unit === 'string' ? sample.unit : '',
        phase: typeof sample.phase === 'string' ? sample.phase : '',
        context: typeof sample.context === 'string' ? sample.context : '',
      };
    });

  const snapshotKey = `${chargePointId}::${connectorId}`;
  meterValueSnapshot.set(snapshotKey, {
    chargePointId,
    connectorId,
    updatedAt: nowIso(),
    meterTimestamp: latestTimestamp,
    sampleCount: parsedSamples.length,
    samples: parsedSamples,
  });
}

/**
 * 將 StatusNotification payload 轉成監控台狀態快照。
 * @param {string} chargePointId CP ID
 * @param {Record<string, unknown>} payload StatusNotification payload
 */
function updateStatusSnapshot(chargePointId, payload) {
  const connectorId = normalizeConnectorId(payload.connectorId);
  const status = typeof payload.status === 'string' ? payload.status : 'Unknown';
  const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : 'NoError';
  const timestamp = typeof payload.timestamp === 'string' ? payload.timestamp : nowIso();
  const info = typeof payload.info === 'string' ? payload.info : '';
  const vendorErrorCode = typeof payload.vendorErrorCode === 'string' ? payload.vendorErrorCode : '';

  if (!statusByCp.has(chargePointId)) {
    statusByCp.set(chargePointId, new Map());
  }

  const cpStatusMap = statusByCp.get(chargePointId);
  cpStatusMap.set(connectorId, {
    chargePointId,
    connectorId,
    status,
    errorCode,
    timestamp,
    info,
    vendorErrorCode,
    updatedAt: nowIso(),
  });
}

/**
 * 從 frame 取得簡要摘要，便於 log 閱讀。
 * @param {unknown[]} frame OCPP frame
 * @returns {Record<string, unknown>} frame 摘要
 */
function getFrameSummary(frame) {
  const messageType = frame[0];
  if (messageType === MESSAGE_TYPE.CALL) {
    return {
      messageType,
      messageId: frame[1],
      action: frame[2],
      payloadKeys: typeof frame[3] === 'object' && frame[3] != null ? Object.keys(frame[3]) : [],
      payload: frame[3] ?? null,
    };
  }
  if (messageType === MESSAGE_TYPE.CALLRESULT) {
    return {
      messageType,
      messageId: frame[1],
      payloadKeys: typeof frame[2] === 'object' && frame[2] != null ? Object.keys(frame[2]) : [],
      payload: frame[2] ?? null,
    };
  }
  if (messageType === MESSAGE_TYPE.CALLERROR) {
    return {
      messageType,
      messageId: frame[1],
      errorCode: frame[2],
      errorDescription: frame[3],
      details: frame[4] ?? null,
    };
  }
  return { messageType };
}

/**
 * 從 WebSocket URL 路徑解析 charge point ID。
 * @param {string} url WebSocket request URL（例如 /CP001?x=1）
 * @returns {string} 解析後的 charge point ID，若無則回傳空字串
 */
function parseChargePointId(url = '/') {
  const path = url.split('?')[0] || '/';
  const parts = path.split('/').filter(Boolean);
  return parts[0] || '';
}

/**
 * 安全解析 JSON，避免例外中斷事件處理流程。
 * @param {unknown} message WebSocket 收到的原始訊息
 * @returns {{ ok: boolean, value: unknown }} 解析成功與資料內容
 */
function safeJsonParse(message) {
  try {
    return { ok: true, value: JSON.parse(String(message)) };
  } catch {
    return { ok: false, value: null };
  }
}

/**
 * 將 OCPP frame（陣列）序列化後送出。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {unknown[]} frame OCPP frame
 */
function sendFrame(socket, frame) {
  log('DEBUG', 'send-frame', { cp: getSocketLabel(socket), ...getFrameSummary(frame) });
  socket.send(JSON.stringify(frame));
}

/**
 * 回覆 OCPP CALLRESULT。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {string} messageId 對應請求的 messageId
 * @param {Record<string, unknown>} payload 回傳資料
 */
function sendCallResult(socket, messageId, payload = {}) {
  log('INFO', 'send-callresult', {
    cp: getSocketLabel(socket),
    messageId,
    payloadKeys: Object.keys(payload),
    payload,
  });
  sendFrame(socket, [MESSAGE_TYPE.CALLRESULT, messageId, payload]);
}

/**
 * 回覆 OCPP CALLERROR。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {string} messageId 對應請求的 messageId
 * @param {string} code OCPP 錯誤碼
 * @param {string} description 錯誤描述
 * @param {Record<string, unknown>} details 錯誤細節
 */
function sendCallError(socket, messageId, code, description, details = {}) {
  log('WARN', 'send-callerror', {
    cp: getSocketLabel(socket),
    messageId,
    code,
    description,
    detailKeys: Object.keys(details),
    details,
  });
  sendFrame(socket, [MESSAGE_TYPE.CALLERROR, messageId, code, description, details]);
}

/**
 * 取得或初始化此 socket 的 CALL 請求佇列。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @returns {Map<string, {resolve: (value: unknown) => void, reject: (error: Error) => void}>}
 */
function ensureCallQueue(socket) {
  if (!callQueues.has(socket)) {
    callQueues.set(socket, new Map());
  }
  return callQueues.get(socket);
}

/**
 * 由伺服端主動送出 CALL，並等待對應的 CALLRESULT/CALLERROR。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {string} action OCPP action 名稱
 * @param {Record<string, unknown>} payload CALL payload
 * @param {number} timeoutMs 等待回覆逾時毫秒數
 * @returns {Promise<unknown>} Charge Point 回覆內容
 */
function sendCall(socket, action, payload = {}, timeoutMs = 15000) {
  const messageId = randomUUID();
  const pending = ensureCallQueue(socket);
  log('INFO', 'send-call', {
    cp: getSocketLabel(socket),
    action,
    messageId,
    payloadKeys: Object.keys(payload),
    payload,
    timeoutMs,
  });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(messageId);
      log('WARN', 'call-timeout', { cp: getSocketLabel(socket), action, messageId, timeoutMs });
      reject(new Error(`Timeout waiting for CALLRESULT: ${action}`));
    }, timeoutMs);

    pending.set(messageId, {
      resolve: (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    });

    sendFrame(socket, [MESSAGE_TYPE.CALL, messageId, action, payload]);
  });
}

/**
 * 驗證 payload 是否為 JSON 物件（不可為 null 或陣列）。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {string} messageId 對應請求的 messageId
 * @param {unknown} payload 要驗證的 payload
 * @returns {boolean} 驗證是否通過
 */
function validatePayloadObject(socket, messageId, payload) {
  if (typeof payload !== 'object' || payload == null || Array.isArray(payload)) {
    log('WARN', 'invalid-payload-object', {
      cp: getSocketLabel(socket),
      messageId,
      payloadType: Array.isArray(payload) ? 'array' : typeof payload,
    });
    sendCallError(
      socket,
      messageId,
      ERROR_CODE.FORMATION_VIOLATION,
      'Payload must be a JSON object',
      {}
    );
    return false;
  }
  return true;
}

/**
 * 驗證 payload 必填欄位是否存在。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {string} messageId 對應請求的 messageId
 * @param {Record<string, unknown>} payload 要驗證的 payload
 * @param {string} action 目前 action 名稱（用於錯誤訊息）
 * @param {string[]} fields 必填欄位清單
 * @returns {boolean} 驗證是否通過
 */
function requireFields(socket, messageId, payload, action, fields) {
  for (const field of fields) {
    if (!(field in payload)) {
      log('WARN', 'missing-required-field', {
        cp: getSocketLabel(socket),
        action,
        messageId,
        field,
      });
      sendCallError(
        socket,
        messageId,
        ERROR_CODE.FORMATION_VIOLATION,
        `${action} missing required field: ${field}`,
        {}
      );
      return false;
    }
  }
  return true;
}

/**
 * 處理 Charge Point 傳來的 CALL（MessageTypeId=2）。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {{chargePointId: string, protocol: string}} state 連線狀態資訊
 * @param {string} messageId 請求 messageId
 * @param {string} action OCPP action 名稱
 * @param {unknown} payload 請求 payload
 */
function handleCall(socket, state, messageId, action, payload) {
  log('INFO', 'handle-call', {
    cp: state.chargePointId,
    action,
    messageId,
  });
  // 所有 action 之前先確保 payload 是合法物件，否則直接回 CALLERROR。
  if (!validatePayloadObject(socket, messageId, payload)) {
    return;
  }

  // 依 action 分流處理，不支援的 action 回 NotSupported。
  switch (action) {
    case 'BootNotification': {
      if (!requireFields(socket, messageId, payload, action, ['chargePointVendor', 'chargePointModel'])) return;
      sendCallResult(socket, messageId, {
        status: 'Accepted',
        currentTime: nowIso(),
        interval: 30,
      });
      break;
    }

    case 'Heartbeat': {
      sendCallResult(socket, messageId, { currentTime: nowIso() });
      break;
    }

    case 'Authorize': {
      if (!requireFields(socket, messageId, payload, action, ['idTag'])) return;
      sendCallResult(socket, messageId, {
        idTagInfo: {
          status: 'Accepted',
          expiryDate: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        },
      });
      break;
    }

    case 'StartTransaction': {
      if (!requireFields(socket, messageId, payload, action, ['connectorId', 'idTag', 'meterStart', 'timestamp'])) return;
      const transactionId = txCounter++;
      transactions.set(transactionId, {
        chargePointId: state.chargePointId,
        startedAt: payload.timestamp,
      });
      log('INFO', 'transaction-started', {
        cp: state.chargePointId,
        transactionId,
        activeTransactions: transactions.size,
      });
      sendCallResult(socket, messageId, {
        transactionId,
        idTagInfo: { status: 'Accepted' },
      });
      break;
    }

    case 'StopTransaction': {
      if (!requireFields(socket, messageId, payload, action, ['transactionId', 'meterStop', 'timestamp'])) return;
      transactions.delete(payload.transactionId);
      log('INFO', 'transaction-stopped', {
        cp: state.chargePointId,
        transactionId: payload.transactionId,
        activeTransactions: transactions.size,
      });
      sendCallResult(socket, messageId, {
        idTagInfo: { status: 'Accepted' },
      });
      break;
    }

    case 'StatusNotification': {
      if (!requireFields(socket, messageId, payload, action, ['connectorId', 'status', 'errorCode'])) return;
      updateStatusSnapshot(state.chargePointId, payload);
      log('INFO', 'status-notification-updated', {
        cp: state.chargePointId,
        connectorId: normalizeConnectorId(payload.connectorId),
        status: typeof payload.status === 'string' ? payload.status : 'Unknown',
        errorCode: typeof payload.errorCode === 'string' ? payload.errorCode : 'NoError',
      });
      publishState('status-notification-updated');
      sendCallResult(socket, messageId, {});
      break;
    }

    case 'MeterValues': {
      if (!requireFields(socket, messageId, payload, action, ['connectorId', 'meterValue'])) return;
      updateMeterValueSnapshot(state.chargePointId, payload);
      log('INFO', 'meter-values-updated', {
        cp: state.chargePointId,
        connectorId: normalizeConnectorId(payload.connectorId),
        rawConnectorId: payload.connectorId,
        meterValueCount: Array.isArray(payload.meterValue) ? payload.meterValue.length : 0,
      });
      publishState('meter-values-updated');
      sendCallResult(socket, messageId, {});
      break;
    }

    case 'DataTransfer': {
      sendCallResult(socket, messageId, {
        status: 'Accepted',
        data: typeof payload.data === 'string' ? payload.data : '',
      });
      break;
    }

    case 'FirmwareStatusNotification':
    case 'DiagnosticsStatusNotification':
    case 'LogStatusNotification': {
      sendCallResult(socket, messageId, {});
      break;
    }

    // OCPP 1.6J Security Extension (CP -> Central System)
    case 'SecurityEventNotification': {
      if (!requireFields(socket, messageId, payload, action, ['type', 'timestamp'])) return;
      log('WARN', 'security-event-notification', {
        cp: state.chargePointId,
        eventType: payload.type,
        eventTimestamp: payload.timestamp,
        techInfo: typeof payload.techInfo === 'string' ? payload.techInfo : '',
      });
      sendCallResult(socket, messageId, {});
      break;
    }

    case 'SignCertificate': {
      if (!requireFields(socket, messageId, payload, action, ['csr'])) return;
      const csr = typeof payload.csr === 'string' ? payload.csr : '';
      log('INFO', 'sign-certificate-request', {
        cp: state.chargePointId,
        csrLength: csr.length,
      });
      sendCallResult(socket, messageId, {
        status: csr.length > 0 ? 'Accepted' : 'Rejected',
      });
      break;
    }

    case 'SignedFirmwareStatusNotification': {
      if (!requireFields(socket, messageId, payload, action, ['status'])) return;
      log('INFO', 'signed-firmware-status', {
        cp: state.chargePointId,
        status: payload.status,
      });
      sendCallResult(socket, messageId, {});
      break;
    }

    default: {
      log('WARN', 'unsupported-action', { cp: state.chargePointId, action, messageId });
      sendCallError(socket, messageId, ERROR_CODE.NOT_SUPPORTED, `Action not supported: ${action}`, {});
      break;
    }
  }
}

/**
 * 處理對應伺服端主動 CALL 的 CALLRESULT（MessageTypeId=3）。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {unknown[]} frame OCPP frame
 */
function handleCallResult(socket, frame) {
  const [, messageId, payload] = frame;
  log('INFO', 'recv-callresult', {
    cp: getSocketLabel(socket),
    messageId,
    payloadKeys: typeof payload === 'object' && payload != null ? Object.keys(payload) : [],
    payload,
  });
  const pending = ensureCallQueue(socket);
  const item = pending.get(messageId);
  if (!item) {
    log('WARN', 'callresult-without-pending', { cp: getSocketLabel(socket), messageId });
    return;
  }

  pending.delete(messageId);
  item.resolve(payload);
}

/**
 * 處理對應伺服端主動 CALL 的 CALLERROR（MessageTypeId=4）。
 * @param {import('ws').WebSocket} socket 當前連線 socket
 * @param {unknown[]} frame OCPP frame
 */
function handleCallError(socket, frame) {
  const [, messageId, errorCode, errorDescription, errorDetails] = frame;
  log('WARN', 'recv-callerror', {
    cp: getSocketLabel(socket),
    messageId,
    errorCode,
    errorDescription,
    detailKeys: typeof errorDetails === 'object' && errorDetails != null ? Object.keys(errorDetails) : [],
    errorDetails,
  });
  const pending = ensureCallQueue(socket);
  const item = pending.get(messageId);
  if (!item) {
    log('WARN', 'callerror-without-pending', { cp: getSocketLabel(socket), messageId });
    return;
  }

  pending.delete(messageId);
  item.reject(
    new Error(
      `CALLERROR(${messageId}) ${errorCode}: ${errorDescription} ${JSON.stringify(errorDetails ?? {})}`
    )
  );
}

const httpServer = createServer((req, res) => {
  const method = req.method ?? 'GET';
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;

  if (pathname === '/health' && method === 'GET') {
    log('DEBUG', 'health-check', { remoteAddress: req.socket.remoteAddress ?? 'unknown' });
    sendJson(res, 200, { ok: true, time: nowIso() });
    return;
  }

  log('WARN', 'http-non-upgrade-request', {
    method,
    url: req.url ?? '',
    remoteAddress: req.socket.remoteAddress ?? 'unknown',
  });
  res.writeHead(426, { 'content-type': 'text/plain' });
  res.end('Upgrade Required: use WebSocket + Sec-WebSocket-Protocol: ocpp1.6');
});

const wss = new WebSocketServer({
  server: httpServer,
  handleProtocols(protocols, request) {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    const protocolList = Array.from(protocols.values());
    log('DEBUG', 'ws-protocol-negotiation', { pathname, offeredProtocols: protocolList });

    if (pathname === DASHBOARD_PATH && protocols.has(DASHBOARD_SUBPROTOCOL)) {
      return DASHBOARD_SUBPROTOCOL;
    }

    if (protocols.has(OCPP_16_SUBPROTOCOL)) {
      return OCPP_16_SUBPROTOCOL;
    }
    log('WARN', 'ws-protocol-rejected', {
      pathname,
      expected: [OCPP_16_SUBPROTOCOL, DASHBOARD_SUBPROTOCOL],
      offeredProtocols: protocolList,
    });
    return false;
  },
});

wss.on('connection', (socket, request) => {
  const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;

  if (pathname === DASHBOARD_PATH) {
    dashboardClients.add(socket);
    log('INFO', 'dashboard-connected', {
      protocol: socket.protocol,
      remoteAddress: request.socket.remoteAddress ?? 'unknown',
      clientCount: dashboardClients.size,
    });

    socket.send(
      JSON.stringify({
        type: 'snapshot',
        time: nowIso(),
        cps: getCpSnapshot(),
        meters: getMeterSnapshot(),
        logs: recentEvents.slice(-200).reverse(),
      })
    );

    socket.on('message', async (raw) => {
      const parsed = safeJsonParse(raw);
      if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value == null || Array.isArray(parsed.value)) {
        sendDashboardMessage(socket, {
          type: 'error',
          error: 'Dashboard message must be a JSON object',
        });
        return;
      }

      const msg = parsed.value;
      if (msg.type !== 'send-call') {
        return;
      }

      const requestId = typeof msg.requestId === 'string' ? msg.requestId : randomUUID();
      const cpId = typeof msg.cpId === 'string' ? msg.cpId.trim() : '';
      const action = typeof msg.action === 'string' ? msg.action.trim() : '';
      const payload =
        typeof msg.payload === 'object' && msg.payload != null && !Array.isArray(msg.payload) ? msg.payload : {};
      const timeoutMs =
        typeof msg.timeoutMs === 'number' && Number.isFinite(msg.timeoutMs)
          ? Math.max(1000, Math.min(60000, msg.timeoutMs))
          : 15000;

      if (!cpId || !action) {
        sendDashboardMessage(socket, {
          type: 'send-call-result',
          requestId,
          ok: false,
          error: 'cpId and action are required',
        });
        return;
      }

      const cpSocket = getOpenSocketByChargePointId(cpId);
      if (!cpSocket) {
        sendDashboardMessage(socket, {
          type: 'send-call-result',
          requestId,
          ok: false,
          cpId,
          action,
          error: `CP not connected: ${cpId}`,
        });
        return;
      }

      try {
        const result = await sendCall(cpSocket, action, payload, timeoutMs);
        sendDashboardMessage(socket, {
          type: 'send-call-result',
          requestId,
          ok: true,
          cpId,
          action,
          result,
        });
      } catch (error) {
        sendDashboardMessage(socket, {
          type: 'send-call-result',
          requestId,
          ok: false,
          cpId,
          action,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    socket.on('close', () => {
      dashboardClients.delete(socket);
      log('INFO', 'dashboard-disconnected', { clientCount: dashboardClients.size });
    });

    socket.on('error', (error) => {
      log('WARN', 'dashboard-socket-error', { message: error.message });
    });
    return;
  }

  const connectionId = randomUUID();
  const parsedCpId = parseChargePointId(request.url);
  const state = {
    connectionId,
    chargePointId: parsedCpId || `unknown-cp-${connectionId.slice(0, 8)}`,
    protocol: socket.protocol,
    connectedAt: nowIso(),
    remoteAddress: request.socket.remoteAddress ?? 'unknown',
  };

  if (!parsedCpId) {
    log('WARN', 'empty-charge-point-id', {
      connectionId,
      assignedChargePointId: state.chargePointId,
      url: request.url ?? '',
    });
  }

  socketStates.set(socket, state);
  registerConnection(socket, state.chargePointId);
  publishState('cp-connected');

  log('INFO', 'ws-connected', {
    connectionId: state.connectionId,
    cp: state.chargePointId,
    protocol: state.protocol || 'none',
    url: request.url ?? '',
    remoteAddress: state.remoteAddress,
    userAgent: request.headers['user-agent'] ?? 'unknown',
    cpConnectionCount: cpConnections.get(state.chargePointId)?.size ?? 0,
  });

  socket.on('message', (raw) => {
    const parsed = safeJsonParse(raw);
    // OCPP JSON over WebSocket 必須是陣列 frame，否則為 FormationViolation。
    if (!parsed.ok || !Array.isArray(parsed.value)) {
      sendCallError(socket, 'unknown', ERROR_CODE.FORMATION_VIOLATION, 'Message must be valid OCPP JSON array', {});
      return;
    }

    const frame = parsed.value;
    const messageType = frame[0];
    log('DEBUG', 'recv-frame', { cp: state.chargePointId, ...getFrameSummary(frame) });

    // MessageTypeId=2 (CALL) 必須是 [2, messageId, action, payload] 長度 4。
    if (messageType === MESSAGE_TYPE.CALL) {
      if (frame.length !== 4) {
        sendCallError(socket, frame[1] ?? 'unknown', ERROR_CODE.FORMATION_VIOLATION, 'CALL frame must have 4 items', {});
        return;
      }

      const [, messageId, action, payload] = frame;
      if (typeof messageId !== 'string' || typeof action !== 'string') {
        sendCallError(socket, frame[1] ?? 'unknown', ERROR_CODE.FORMATION_VIOLATION, 'Invalid CALL frame fields', {});
        return;
      }

      handleCall(socket, state, messageId, action, payload);
      return;
    }

    // MessageTypeId=3 (CALLRESULT) 只接受長度 3。
    if (messageType === MESSAGE_TYPE.CALLRESULT) {
      if (frame.length !== 3) {
        return;
      }
      handleCallResult(socket, frame);
      return;
    }

    // MessageTypeId=4 (CALLERROR) 只接受長度 5。
    if (messageType === MESSAGE_TYPE.CALLERROR) {
      if (frame.length !== 5) {
        return;
      }
      handleCallError(socket, frame);
      return;
    }

    // 未知 MessageTypeId 視為 ProtocolError。
    sendCallError(socket, frame[1] ?? 'unknown', ERROR_CODE.PROTOCOL_ERROR, `Unknown MessageTypeId: ${messageType}`, {});
  });

  socket.on('close', (code, reason) => {
    const pending = ensureCallQueue(socket);
    const pendingCount = pending.size;
    for (const [messageId, item] of pending.entries()) {
      log('WARN', 'reject-pending-on-close', {
        cp: state.chargePointId,
        messageId,
      });
      item.reject(new Error(`Socket closed before response: ${messageId}`));
    }
    pending.clear();
    log('INFO', 'ws-disconnected', {
      connectionId: state.connectionId,
      cp: state.chargePointId,
      code,
      reason: String(reason || ''),
      pendingCalls: pendingCount,
      cpConnectionCountBeforeCleanup: cpConnections.get(state.chargePointId)?.size ?? 0,
    });
    unregisterConnection(socket, state.chargePointId);
    socketStates.delete(socket);
    publishState('cp-disconnected');
  });

  socket.on('error', (error) => {
    log('ERROR', 'ws-socket-error', {
      cp: state.chargePointId,
      message: error.message,
      stack: error.stack ?? '',
    });
  });

  // Example: send TriggerMessage shortly after connect to verify bidirectional CALL handling.
  setTimeout(async () => {
    // 只在連線仍開啟時才主動發送 CALL。
    if (socket.readyState !== socket.OPEN) return;

    try {
      const result = await sendCall(socket, 'TriggerMessage', {
        requestedMessage: 'Heartbeat',
      });
      log('INFO', 'trigger-message-result', {
        cp: state.chargePointId,
        result,
      });
    } catch (error) {
      log('WARN', 'trigger-message-error', {
        cp: state.chargePointId,
        error: String(error),
      });
    }
  }, 3000);
});

httpServer.listen(port, host, () => {
  log('INFO', 'ocpp-server-started', {
    endpoint: `ws://${host}:${port}`,
    subprotocol: OCPP_16_SUBPROTOCOL,
    pathFormat: 'ws://<host>:<port>/<chargePointId>',
    dashboardEndpoint: `ws://${host}:${port}${DASHBOARD_PATH}`,
    dashboardSubprotocol: DASHBOARD_SUBPROTOCOL,
    pid: process.pid,
  });
});
