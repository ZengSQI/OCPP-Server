This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## OCPP 1.6 WebSocket Server

Run OCPP central system server:

```bash
npm run ocpp:server
```

Default endpoint:

- `ws://localhost:9220/<chargePointId>`
- WebSocket subprotocol: `ocpp1.6`
- Health check: `http://localhost:9220/health`

Environment variables:

- `OCPP_HOST` (default: `0.0.0.0`)
- `OCPP_PORT` (default: `9220`)

Implemented OCPP 1.6 message handling:

- `BootNotification`
- `Heartbeat`
- `Authorize`
- `StartTransaction`
- `StopTransaction`
- `StatusNotification`
- `MeterValues`
- `DataTransfer`
- `FirmwareStatusNotification`
- `DiagnosticsStatusNotification`
- `LogStatusNotification`
- Security Extension:
  - `SecurityEventNotification`
  - `SignCertificate`
  - `SignedFirmwareStatusNotification`

Debug interface for App control panel:

- `WebSocket /dashboard`（subprotocol: `ocpp-debug.v1`）
  - server 主動推送 CP 連線狀態、MeterValues 快照與 logs
  - 前端透過 websocket message `type: "send-call"` 下發指令給指定 CP
  - server 回覆 `type: "send-call-result"`（成功/失敗）

## 一起啟動 App + OCPP Server

開發模式同時啟動 Next 與 OCPP server：

```bash
npm run dev:all
```

正式模式同時啟動 Next 與 OCPP server：

```bash
npm run start:all
```

你也可以單獨啟動 OCPP server：

```bash
npm run ocpp:server
```
