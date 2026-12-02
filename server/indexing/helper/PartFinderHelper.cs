// PartFinderHelper - Windows calls the indexer needs (hidden desktop, window listing/capture, keep-awake).
// Compiled ONCE at build time (server/scripts/build-helper.cjs -> PartFinderHelper.dll) so nothing is compiled
// on the user's PC at run time. Keep this C# 5 compatible: it is built with the .NET Framework csc.exe that
// ships with Windows, so no SDK install is needed.
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
using System.Drawing; using System.Drawing.Imaging;
public static class HiddenDesk {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int Left, Top, Right, Bottom; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktopW(string name, IntPtr dev, IntPtr devmode, int flags, uint access, IntPtr sa);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desk, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
    IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  // Job object: every Creo process we start is put in a job that Windows tears down (killing all of its
  // processes) the moment the indexer's PowerShell exits for ANY reason - normal end, crash, being killed, or
  // the app quitting. Without it a hidden Creo outlives the run and nobody can see it to close it.
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  static IntPtr job = IntPtr.Zero;
  static bool EnsureJob() {
    if (job != IntPtr.Zero) return true;
    IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
    if (j == IntPtr.Zero) return false;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr p = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, p, false);
      if (!SetInformationJobObject(j, 9, p, (uint)size)) { CloseHandle(j); return false; } // 9 = JobObjectExtendedLimitInformation
    } finally { Marshal.FreeHGlobal(p); }
    job = j; return true;
  }
  static IntPtr desk = IntPtr.Zero; static string name;
  public static void Open(string n) {
    name = n; desk = CreateDesktopW(n, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
  public static void Close() { if (desk != IntPtr.Zero) { CloseDesktop(desk); desk = IntPtr.Zero; } }
  // visible=false: Creo draws on the hidden desktop; visible=true: on the user's normal desktop (troubleshooting).
  public static int Start(string cmdLine, string cwd, bool visible) {
    STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
    if (!visible) si.lpDesktop = "WinSta0\\" + name;
    PROCESS_INFORMATION pi;
    // CREATE_NO_WINDOW: the cmd/bat launcher gets no console window (a Windows Terminal window would
    // otherwise appear on the user's screen) and does not inherit our stdout pipe.
    // CREATE_SUSPENDED (0x4): start frozen, put it in the job, then let it run - so none of its children can
    // be created before the job is in place.
    if (!CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, 0x08000004, IntPtr.Zero, cwd, ref si, out pi))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    try { if (EnsureJob()) AssignProcessToJobObject(job, pi.hProcess); } catch { } // best effort: still run if it fails
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess); return pi.dwProcessId;
  }
  // Top-level windows on the hidden desktop: "hwnd|pid|visible|class|title|width|height"
  public static string[] ListWindows() {
    List<string> r = new List<string>();
    if (desk == IntPtr.Zero) return r.ToArray();
    EnumDesktopWindows(desk, delegate(IntPtr h, IntPtr l) {
      StringBuilder c = new StringBuilder(256), t = new StringBuilder(512); uint pid; RECT rc;
      GetClassNameW(h, c, 256); GetWindowTextW(h, t, 512); GetWindowThreadProcessId(h, out pid); GetWindowRect(h, out rc);
      r.Add(h.ToInt64() + "|" + pid + "|" + (IsWindowVisible(h) ? 1 : 0) + "|" + c + "|" + t + "|" + (rc.Right - rc.Left) + "|" + (rc.Bottom - rc.Top));
      return true;
    }, IntPtr.Zero);
    return r.ToArray();
  }
  // Same, but for the user's normal desktop (-Visible mode), limited to windows owned by the given processes.
  public static string[] ListWindowsForPids(uint[] pids) {
    List<string> r = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (Array.IndexOf(pids, pid) < 0) return true;
      StringBuilder c = new StringBuilder(256), t = new StringBuilder(512); RECT rc;
      GetClassNameW(h, c, 256); GetWindowTextW(h, t, 512); GetWindowRect(h, out rc);
      r.Add(h.ToInt64() + "|" + pid + "|" + (IsWindowVisible(h) ? 1 : 0) + "|" + c + "|" + t + "|" + (rc.Right - rc.Left) + "|" + (rc.Bottom - rc.Top));
      return true;
    }, IntPtr.Zero);
    return r.ToArray();
  }
  public static bool Capture(long hwnd, string path) {
    try {
      RECT rc; if (!GetWindowRect(new IntPtr(hwnd), out rc)) return false;
      int w = rc.Right - rc.Left, hgt = rc.Bottom - rc.Top; if (w < 20 || hgt < 20 || w > 8000 || hgt > 8000) return false;
      using (Bitmap bmp = new Bitmap(w, hgt))
      using (Graphics g = Graphics.FromImage(bmp)) {
        IntPtr hdc = g.GetHdc(); bool ok = PrintWindow(new IntPtr(hwnd), hdc, 2); g.ReleaseHdc(hdc);
        if (!ok) return false; bmp.Save(path, ImageFormat.Png); return true;
      }
    } catch { return false; }
  }
}

// Keeps Windows from sleeping while an index run is in progress. SetThreadExecutionState applies to the
// calling thread, so call On() and Off() from the same (script) thread; it also resets when the process exits.
public static class KeepAwake {
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
  const uint ES_CONTINUOUS = 0x80000000, ES_SYSTEM_REQUIRED = 0x00000001;
  public static uint On()  { return SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED); }
  public static void Off() { SetThreadExecutionState(ES_CONTINUOUS); }
}

public static class HelperInfo {
  public const string Version = "2"; // 2: Creo runs inside a kill-on-close job object
}
