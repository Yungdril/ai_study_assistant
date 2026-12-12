export default function MobileTopBar({ sidebarOpen, setSidebarOpen }) {
  return (
    <div className="flex items-center justify-between px-4 py-3 bg-slate-900 border-b border-slate-800 md:hidden flex-shrink-0">
      <h1 className="flex items-center gap-2 text-lg font-bold">
        <img src="/smartpal-logo1.png" alt="" aria-hidden="true" className="h-8 w-8 rounded-md object-contain" />
        SmartPal
      </h1>
      <button onClick={() => setSidebarOpen(!sidebarOpen)} className="text-2xl">
        ☰
      </button>
    </div>
  );
}
