import OcppDebugPanel from "@/app/components/ocpp-debug-panel";

export default function Home() {
  return (
    <div className="min-h-screen bg-zinc-950">
      <header className="mx-auto w-full max-w-7xl px-4 pb-2 pt-6 md:px-8">
        <h1 className="text-2xl font-bold text-zinc-100">OCPP 1.6 Server 除錯介面</h1>
        <p className="mt-1 text-sm text-zinc-300">
          以 Central System 身分對目前在線的 CP 下發指令，並查看所有訊息紀錄。
        </p>
      </header>
      <main>
        <OcppDebugPanel />
      </main>
    </div>
  );
}
