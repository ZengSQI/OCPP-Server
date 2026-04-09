'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

type CpConnection = {
  connectionId: string;
  protocol: string;
  connectedAt: string;
  remoteAddress: string;
};

type ChargePointItem = {
  chargePointId: string;
  connectionCount: number;
  connections: CpConnection[];
  connectorStatuses: {
    chargePointId: string;
    connectorId: number;
    status: string;
    errorCode: string;
    timestamp: string;
    info: string;
    vendorErrorCode: string;
    updatedAt: string;
  }[];
  currentStatus: {
    chargePointId: string;
    connectorId: number;
    status: string;
    errorCode: string;
    timestamp: string;
    info: string;
    vendorErrorCode: string;
    updatedAt: string;
  } | null;
};

type MeterSample = {
  value: string;
  measurand: string;
  unit: string;
  phase: string;
  context: string;
};

type MeterSnapshot = {
  chargePointId: string;
  connectorId: number;
  updatedAt: string;
  meterTimestamp: string;
  sampleCount: number;
  samples: MeterSample[];
};

type DebugLogItem = {
  time: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
  message: string;
  meta: Record<string, unknown>;
};

type DashboardSnapshotMessage = {
  type: 'snapshot';
  time: string;
  cps: ChargePointItem[];
  meters: MeterSnapshot[];
  logs: DebugLogItem[];
};

type DashboardStateMessage = {
  type: 'state';
  time: string;
  reason: string;
  cpCount: number;
  cps: ChargePointItem[];
  meters: MeterSnapshot[];
};

type DashboardLogMessage = {
  type: 'log';
  entry: DebugLogItem;
};

type DashboardSendCallResultMessage = {
  type: 'send-call-result';
  requestId: string;
  ok: boolean;
  cpId?: string;
  action?: string;
  result?: unknown;
  error?: string;
};

type DashboardMessage =
  | DashboardSnapshotMessage
  | DashboardStateMessage
  | DashboardLogMessage
  | DashboardSendCallResultMessage;

type ActionTemplate = {
  action: string;
  payload: Record<string, unknown>;
};

const DASHBOARD_SUBPROTOCOL = 'ocpp-debug.v1';

const ACTION_TEMPLATES: ActionTemplate[] = [
  {
    action: 'RemoteStartTransaction',
    payload: {
      connectorId: 1,
      idTag: 'DEBUG-TAG-001',
    },
  },
  {
    action: 'RemoteStopTransaction',
    payload: {
      transactionId: 1,
    },
  },
  {
    action: 'TriggerMessage',
    payload: {
      requestedMessage: 'Heartbeat',
    },
  },
  {
    action: 'ChangeAvailability',
    payload: {
      connectorId: 1,
      type: 'Operative',
    },
  },
  {
    action: 'Reset',
    payload: {
      type: 'Soft',
    },
  },
  {
    action: 'UnlockConnector',
    payload: {
      connectorId: 1,
    },
  },
  {
    action: 'ClearCache',
    payload: {},
  },
  {
    action: 'GetConfiguration',
    payload: {
      key: ['MeterValueSampleInterval'],
    },
  },
  {
    action: 'ChangeConfiguration',
    payload: {
      key: 'MeterValueSampleInterval',
      value: '10',
    },
  },
  {
    action: 'GetLog',
    payload: {
      logType: 'DiagnosticsLog',
      requestId: 1,
      retries: 0,
      retryInterval: 60,
      remoteLocation: 'https://example.com/ocpp/log-upload',
    },
  },
  {
    action: 'SignedUpdateFirmware',
    payload: {
      requestId: 1,
      retries: 1,
      retryInterval: 60,
      firmware: {
        location: 'https://example.com/firmware/signed.bin',
        retrieveDate: new Date(Date.now() + 60_000).toISOString(),
        signature: 'BASE64_SIGNATURE',
        signingCertificate: '-----BEGIN CERTIFICATE-----...-----END CERTIFICATE-----',
      },
    },
  },
  {
    action: 'InstallCertificate',
    payload: {
      certificateType: 'CentralSystemRootCertificate',
      certificate: '-----BEGIN CERTIFICATE-----...-----END CERTIFICATE-----',
    },
  },
  {
    action: 'DeleteCertificate',
    payload: {
      certificateHashData: {
        hashAlgorithm: 'SHA256',
        issuerNameHash: '0123456789abcdef',
        issuerKeyHash: 'fedcba9876543210',
        serialNumber: '01',
      },
    },
  },
  {
    action: 'GetInstalledCertificateIds',
    payload: {
      certificateType: ['CentralSystemRootCertificate'],
    },
  },
];

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function getConnectorEnergyValue(meter?: MeterSnapshot): { value: string; unit: string } {
  if (!meter) {
    return { value: 'N/A', unit: '-' };
  }

  const sample = meter.samples.find(
    (item) => item.measurand === 'Energy.Active.Import.Register'
  );

  if (!sample) {
    return { value: 'N/A', unit: '-' };
  }

  return {
    value: sample.value || '-',
    unit: sample.unit || '-',
  };
}

function getConnectorLabel(connectorId: number | null | undefined): string {
  if (connectorId === 0) {
    return 'CP';
  }
  if (typeof connectorId === 'number' && Number.isFinite(connectorId)) {
    return `Connector ${connectorId}`;
  }
  return '-';
}

function getLogChannel(message: string): 'send' | 'recv' | 'other' {
  if (message.startsWith('send-')) return 'send';
  if (message.startsWith('recv-')) return 'recv';
  return 'other';
}

function getMessageBadgeClass(message: string): string {
  if (message === 'send-call') {
    return 'rounded border border-cyan-800 bg-cyan-950 px-2 py-0.5 text-cyan-300';
  }
  if (message.includes('callresult')) {
    return 'rounded border border-lime-800 bg-lime-950 px-2 py-0.5 text-lime-300';
  }
  return '';
}

function getTemplate(action: string): ActionTemplate {
  return ACTION_TEMPLATES.find((item) => item.action === action) ?? {
    action,
    payload: {},
  };
}

function toDashboardWsUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/$/, '');
  if (normalized.startsWith('https://')) {
    return `${normalized.replace(/^https:/, 'wss:')}/dashboard`;
  }
  if (normalized.startsWith('http://')) {
    return `${normalized.replace(/^http:/, 'ws:')}/dashboard`;
  }
  if (normalized.startsWith('wss://') || normalized.startsWith('ws://')) {
    return `${normalized}/dashboard`;
  }
  return `ws://${normalized}/dashboard`;
}

export default function OcppDebugPanel() {
  const [serverBaseUrl, setServerBaseUrl] = useState('http://localhost:9220');
  const [cps, setCps] = useState<ChargePointItem[]>([]);
  const [meters, setMeters] = useState<MeterSnapshot[]>([]);
  const [logs, setLogs] = useState<DebugLogItem[]>([]);
  const [selectedCpId, setSelectedCpId] = useState('');
  const [action, setAction] = useState('RemoteStartTransaction');
  const [payloadText, setPayloadText] = useState(pretty(getTemplate('RemoteStartTransaction').payload));
  const [timeoutMs, setTimeoutMs] = useState(15000);
  const [busy, setBusy] = useState(false);
  const [lastResult, setLastResult] = useState<unknown>(null);
  const [errorText, setErrorText] = useState('');
  const [streamConnected, setStreamConnected] = useState(false);
  const [streamUrl, setStreamUrl] = useState('');
  const [showSend, setShowSend] = useState(true);
  const [showRecv, setShowRecv] = useState(true);
  const [showOther, setShowOther] = useState(true);
  const [showInfo, setShowInfo] = useState(true);
  const [showWarn, setShowWarn] = useState(true);
  const [showError, setShowError] = useState(true);
  const [showDebug, setShowDebug] = useState(true);

  const streamRef = useRef<WebSocket | null>(null);
  const serverBaseUrlRef = useRef(serverBaseUrl);
  const pendingRequestsRef = useRef<Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout> }>>(new Map());

  const cpOptions = useMemo(() => cps.map((item) => item.chargePointId), [cps]);
  const metersByCp = useMemo(() => {
    const map = new Map<string, Map<number, MeterSnapshot>>();
    for (const meter of meters) {
      if (!map.has(meter.chargePointId)) {
        map.set(meter.chargePointId, new Map());
      }
      map.get(meter.chargePointId)?.set(meter.connectorId, meter);
    }
    return map;
  }, [meters]);
  const filteredLogs = useMemo(() => {
    return logs.filter((item) => {
      const channel = getLogChannel(item.message);
      if (channel === 'send' && !showSend) return false;
      if (channel === 'recv' && !showRecv) return false;
      if (channel === 'other' && !showOther) return false;
      if (item.level === 'INFO' && !showInfo) return false;
      if (item.level === 'WARN' && !showWarn) return false;
      if (item.level === 'ERROR' && !showError) return false;
      if (item.level === 'DEBUG' && !showDebug) return false;
      return true;
    });
  }, [logs, showDebug, showError, showInfo, showOther, showRecv, showSend, showWarn]);

  const applyTemplate = useCallback((nextAction: string) => {
    setAction(nextAction);
    setPayloadText(pretty(getTemplate(nextAction).payload));
  }, []);

  const applyCpList = useCallback((cpList: ChargePointItem[]) => {
    const normalized = cpList.map((cp) => ({
      ...cp,
      connectorStatuses: Array.isArray(cp.connectorStatuses) ? cp.connectorStatuses : [],
      currentStatus:
        cp.currentStatus && typeof cp.currentStatus === 'object' ? cp.currentStatus : null,
    }));
    setCps(normalized);
    setSelectedCpId((prev) => {
      if (prev && normalized.some((item) => item.chargePointId === prev)) return prev;
      return normalized[0]?.chargePointId ?? '';
    });
  }, []);

  const applyMeterList = useCallback((meterList: MeterSnapshot[]) => {
    const normalized = meterList
      .filter((m) => m && typeof m === 'object')
      .map((m) => ({
        ...m,
        connectorId:
          typeof m.connectorId === 'number' && Number.isFinite(m.connectorId)
            ? m.connectorId
            : 0,
        samples: Array.isArray(m.samples) ? m.samples : [],
      }));
    setMeters(normalized);
  }, []);

  useEffect(() => {
    serverBaseUrlRef.current = serverBaseUrl;
  }, [serverBaseUrl]);

  const connectStream = useCallback((baseUrl?: string) => {
    const url = toDashboardWsUrl((baseUrl ?? serverBaseUrlRef.current).trim());
    setStreamUrl(url);

    if (streamRef.current) {
      streamRef.current.close(1000, 'reconnect');
      streamRef.current = null;
    }

    for (const pending of pendingRequestsRef.current.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Dashboard stream reconnected'));
    }
    pendingRequestsRef.current.clear();

    const ws = new WebSocket(url, DASHBOARD_SUBPROTOCOL);
    streamRef.current = ws;

    ws.onopen = () => {
      if (streamRef.current !== ws) return;
      setStreamConnected(true);
      setErrorText('');
    };

    ws.onclose = () => {
      if (streamRef.current !== ws) return;
      setStreamConnected(false);
      for (const pending of pendingRequestsRef.current.values()) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Dashboard stream disconnected'));
      }
      pendingRequestsRef.current.clear();
    };

    ws.onerror = () => {
      if (streamRef.current !== ws) return;
      setErrorText('Dashboard WebSocket 連線失敗，請確認 OCPP server 正在運行且支援 ocpp-debug.v1');
    };

    ws.onmessage = (event) => {
      if (streamRef.current !== ws) return;
      try {
        const msg = JSON.parse(String(event.data)) as DashboardMessage;
        if (msg.type === 'snapshot') {
          applyCpList(Array.isArray(msg.cps) ? msg.cps : []);
          applyMeterList(Array.isArray(msg.meters) ? msg.meters : []);
          setLogs(Array.isArray(msg.logs) ? msg.logs : []);
          return;
        }

        if (msg.type === 'state') {
          applyCpList(Array.isArray(msg.cps) ? msg.cps : []);
          applyMeterList(Array.isArray(msg.meters) ? msg.meters : []);
          return;
        }

        if (msg.type === 'log') {
          setLogs((prev) => [msg.entry, ...prev].slice(0, 500));
          return;
        }

        if (msg.type === 'send-call-result') {
          const pending = pendingRequestsRef.current.get(msg.requestId);
          if (!pending) return;
          clearTimeout(pending.timeout);
          pendingRequestsRef.current.delete(msg.requestId);
          if (msg.ok) {
            pending.resolve(msg);
          } else {
            pending.reject(new Error(msg.error || 'send-call failed'));
          }
        }
      } catch {
        // ignore malformed message
      }
    };
  }, [applyCpList, applyMeterList]);

  useEffect(() => {
    connectStream(serverBaseUrlRef.current);
    return () => {
      if (streamRef.current) {
        streamRef.current.close(1000, 'component unmount');
      }
    };
  }, [connectStream]);

  const sendCall = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      if (!selectedCpId) {
        setErrorText('目前沒有可操作的 CP，請先確認 CP 已連線');
        return;
      }

      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(payloadText);
        if (typeof parsed !== 'object' || parsed == null || Array.isArray(parsed)) {
          setErrorText('Payload 必須是 JSON 物件');
          return;
        }
        payload = parsed as Record<string, unknown>;
      } catch {
        setErrorText('Payload JSON 格式錯誤');
        return;
      }

      setBusy(true);
      setErrorText('');
      setLastResult(null);

      try {
        const ws = streamRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          throw new Error('Dashboard stream 未連線，無法送出指令');
        }

        const requestId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;

        const result = await new Promise<unknown>((resolve, reject) => {
          const timeout = setTimeout(() => {
            pendingRequestsRef.current.delete(requestId);
            reject(new Error('send-call timeout'));
          }, Math.max(2000, timeoutMs + 1000));

          pendingRequestsRef.current.set(requestId, { resolve, reject, timeout });

          ws.send(
            JSON.stringify({
              type: 'send-call',
              requestId,
              cpId: selectedCpId,
              action,
              payload,
              timeoutMs,
            })
          );
        });

        setLastResult(result);
      } catch (error) {
        setErrorText(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [action, payloadText, selectedCpId, timeoutMs]
  );

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 pb-8 pt-6 md:px-8">
      <section className="rounded-xl border border-zinc-700 bg-zinc-900 p-4">
        <h2 className="text-lg font-semibold text-zinc-100">Server 監控串流（WebSocket）</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[1fr_auto]">
          <input
            className="rounded-md border border-zinc-600 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
            value={serverBaseUrl}
            onChange={(e) => setServerBaseUrl(e.target.value)}
            placeholder="http://localhost:9220"
          />
          <button
            className="rounded-md border border-zinc-500 px-4 py-2 text-sm font-semibold text-zinc-100"
            onClick={() => connectStream(serverBaseUrl)}
            type="button"
          >
            重新連線串流
          </button>
        </div>
        <p className="mt-2 text-sm text-zinc-300">
          Stream: {streamConnected ? '已連線' : '未連線'} | {streamUrl || '-'}
        </p>
        <p className="mt-1 text-sm text-zinc-300">已連線 CP 數量：{cps.length}</p>
      </section>

      <section className="rounded-xl border border-zinc-700 bg-zinc-900 p-4">
        <h2 className="text-lg font-semibold text-zinc-100">由 Server 下發指令到 CP</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[1fr_420px]">
          <form className="space-y-3" onSubmit={(e) => void sendCall(e)}>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <select
                className="rounded-md border border-zinc-600 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
                value={selectedCpId}
                onChange={(e) => setSelectedCpId(e.target.value)}
              >
                {cpOptions.length === 0 && <option value="">(尚無已連線 CP)</option>}
                {cpOptions.map((cpId) => (
                  <option key={cpId} value={cpId}>
                    {cpId}
                  </option>
                ))}
              </select>

              <select
                className="rounded-md border border-zinc-600 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
                value={action}
                onChange={(e) => applyTemplate(e.target.value)}
              >
                {ACTION_TEMPLATES.map((item) => (
                  <option key={item.action} value={item.action}>
                    {item.action}
                  </option>
                ))}
              </select>

              <input
                className="rounded-md border border-zinc-600 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
                type="number"
                min={1000}
                max={60000}
                step={1000}
                value={timeoutMs}
                onChange={(e) => setTimeoutMs(Number(e.target.value) || 15000)}
                placeholder="timeoutMs"
              />
            </div>

            <textarea
              className="min-h-36 w-full rounded-md border border-zinc-600 bg-zinc-950 p-3 font-mono text-xs text-zinc-100"
              value={payloadText}
              onChange={(e) => setPayloadText(e.target.value)}
            />

            <div className="flex flex-wrap items-center gap-2">
              <button
                className="rounded-md border border-cyan-700 bg-cyan-950 px-4 py-2 text-sm font-semibold text-cyan-100 shadow-sm shadow-cyan-950/60 transition-colors hover:bg-cyan-900 disabled:cursor-not-allowed disabled:border-zinc-700 disabled:bg-zinc-900 disabled:text-zinc-500"
                disabled={busy || !selectedCpId}
                type="submit"
              >
                {busy ? 'Sending...' : '送出 CALL'}
              </button>
              {ACTION_TEMPLATES.map((item) => (
                <button
                  key={item.action}
                  type="button"
                  className="rounded-md border border-zinc-600 bg-zinc-950 px-3 py-1 text-xs text-zinc-200"
                  onClick={() => applyTemplate(item.action)}
                >
                  {item.action}
                </button>
              ))}
            </div>
          </form>
          <div className="p-3">
            <h3 className="text-sm font-semibold text-zinc-100">Call Result</h3>
            <div className="mt-2 h-80 overflow-x-auto overflow-y-auto rounded-md border border-zinc-700 bg-zinc-950 p-3">
              {lastResult !== null ? (
                <pre className="p-0 text-xs text-zinc-100">{pretty(lastResult)}</pre>
              ) : (
                <p className="px-3 py-2 text-sm text-zinc-400">
                  尚無結果
                </p>
              )}
            </div>
          </div>
        </div>

        {errorText && (
          <pre className="mt-3 overflow-x-auto rounded-md border border-red-800 bg-red-950 p-3 text-sm text-red-300">
            {errorText}
          </pre>
        )}
      </section>

      <section className="rounded-xl border border-zinc-700 bg-zinc-900 p-4">
        <h2 className="text-lg font-semibold text-zinc-100">CP 監控台</h2>
        {cps.length === 0 && <p className="mt-3 text-sm text-zinc-400">目前沒有已連線 CP</p>}
        <div className="mt-3 space-y-3">
          {cps.map((cp) => {
            const statuses = Array.isArray(cp.connectorStatuses) ? cp.connectorStatuses : [];
            const cpMeterMap = metersByCp.get(cp.chargePointId);
            const connectorSet = new Set<number>();
            for (const s of statuses) {
              if (s.connectorId > 0) {
                connectorSet.add(s.connectorId);
              }
            }
            for (const meter of cpMeterMap?.values() ?? []) {
              if (meter.connectorId > 0) {
                connectorSet.add(meter.connectorId);
              }
            }
            const connectors = Array.from(connectorSet.values()).sort((a, b) => a - b);

            return (
              <article key={cp.chargePointId} className="rounded-md border border-zinc-700 bg-zinc-950 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-zinc-100">
                    {cp.chargePointId} ({cp.connectionCount} 連線)
                  </p>
                <span className="rounded border border-emerald-800 bg-emerald-950 px-2 py-0.5 text-xs font-semibold text-emerald-300">
                  Online
                </span>
                </div>
                <p className="mt-1 text-xs text-zinc-400">
                  目前狀態：{cp.currentStatus?.status ?? 'Unknown'} | Error: {cp.currentStatus?.errorCode ?? 'N/A'} | Connector:{' '}
                  {getConnectorLabel(cp.currentStatus?.connectorId)}
                </p>

                {connectors.length === 0 ? (
                  <p className="mt-2 text-xs text-zinc-500">尚未收到 connector 狀態或 meter values</p>
                ) : (
                  <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-2">
                    {connectors.map((connectorId) => {
                      const status = statuses.find((s) => s.connectorId === connectorId);
                      const meter = cpMeterMap?.get(connectorId);
                      const energy = getConnectorEnergyValue(meter);
                      return (
                        <section
                          key={`${cp.chargePointId}-${connectorId}`}
                          className="rounded-md border border-zinc-800 bg-zinc-900 p-3"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <p className="text-sm font-semibold text-zinc-100">{getConnectorLabel(connectorId)}</p>
                            <div className="rounded border border-indigo-800 bg-indigo-950 px-2 py-1 text-right">
                              <p className="text-[11px] font-semibold text-indigo-300">Energy</p>
                              <p className="text-sm font-bold text-indigo-200">{energy.value}</p>
                              <p className="text-[11px] text-indigo-400">{energy.unit}</p>
                            </div>
                          </div>
                          <p className="mt-1 text-xs text-zinc-300">
                            Status: {status?.status ?? 'Unknown'} | Error: {status?.errorCode ?? 'N/A'}
                          </p>
                          <p className="mt-1 text-xs text-zinc-400">
                            Status Time: {status?.timestamp ?? '-'}
                          </p>

                          {meter ? (
                            <div className="mt-2">
                              <p className="text-xs text-zinc-300">
                                Meter Time: {meter.meterTimestamp} | Samples: {meter.sampleCount}
                              </p>
                              <div className="mt-1 overflow-x-auto rounded border border-zinc-800 bg-zinc-950">
                                <table className="min-w-full text-xs">
                                  <thead className="bg-zinc-950 text-zinc-300">
                                    <tr>
                                      <th className="px-2 py-1 text-left">Measurand</th>
                                      <th className="px-2 py-1 text-left">Value</th>
                                      <th className="px-2 py-1 text-left">Unit</th>
                                      <th className="px-2 py-1 text-left">Phase</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {meter.samples.length === 0 ? (
                                      <tr>
                                        <td className="px-2 py-1 text-zinc-500" colSpan={4}>
                                          無 sample
                                        </td>
                                      </tr>
                                    ) : (
                                      meter.samples.map((sample, idx) => (
                                        <tr key={`${cp.chargePointId}-${connectorId}-${idx}`} className="border-t border-zinc-800">
                                          <td className="px-2 py-1">{sample.measurand || '-'}</td>
                                          <td className="px-2 py-1">{sample.value || '-'}</td>
                                          <td className="px-2 py-1">{sample.unit || '-'}</td>
                                          <td className="px-2 py-1">{sample.phase || '-'}</td>
                                        </tr>
                                      ))
                                    )}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          ) : (
                            <p className="mt-2 text-xs text-zinc-500">尚未收到 MeterValues</p>
                          )}
                        </section>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-zinc-700 bg-zinc-900 p-4">
        <h2 className="text-lg font-semibold text-zinc-100">Server 訊息紀錄</h2>
        <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2">
          <div className="rounded border border-zinc-700 bg-zinc-950 p-2">
            <p className="text-xs font-semibold text-zinc-300">Channel</p>
            <div className="mt-1 flex flex-wrap gap-3 text-xs text-zinc-200">
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={showSend} onChange={(e) => setShowSend(e.target.checked)} />
                send
              </label>
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={showRecv} onChange={(e) => setShowRecv(e.target.checked)} />
                recv
              </label>
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={showOther} onChange={(e) => setShowOther(e.target.checked)} />
                other
              </label>
            </div>
          </div>
          <div className="rounded border border-zinc-700 bg-zinc-950 p-2">
            <p className="text-xs font-semibold text-zinc-300">Level</p>
            <div className="mt-1 flex flex-wrap gap-3 text-xs text-zinc-200">
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={showInfo} onChange={(e) => setShowInfo(e.target.checked)} />
                INFO
              </label>
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={showWarn} onChange={(e) => setShowWarn(e.target.checked)} />
                WARN
              </label>
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={showError} onChange={(e) => setShowError(e.target.checked)} />
                ERROR
              </label>
              <label className="inline-flex items-center gap-1">
                <input type="checkbox" checked={showDebug} onChange={(e) => setShowDebug(e.target.checked)} />
                DEBUG
              </label>
            </div>
          </div>
        </div>
        <div className="mt-3 max-h-[42rem] space-y-2 overflow-auto pr-1">
          {filteredLogs.length === 0 && <p className="text-sm text-zinc-400">目前尚無符合篩選條件的訊息</p>}
          {filteredLogs.map((item, index) => (
            <article
              key={`${item.time}-${item.message}-${index}`}
              className={`rounded-md border p-3 ${
                item.level === 'ERROR'
                  ? 'border-red-800 bg-red-950'
                  : item.level === 'WARN'
                    ? 'border-amber-800 bg-amber-950'
                    : item.level === 'DEBUG'
                      ? 'border-sky-800 bg-sky-950'
                      : 'border-zinc-700 bg-zinc-950'
              }`}
            >
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-300">
                <span>{item.time}</span>
                <span>{item.level}</span>
                <span className={getMessageBadgeClass(item.message) || undefined}>{item.message}</span>
              </div>
              <pre className="mt-2 overflow-x-auto rounded bg-zinc-900 p-2 text-xs text-zinc-100">{pretty(item.meta)}</pre>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
