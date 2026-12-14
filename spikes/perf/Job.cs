using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

// Assign a suspended root process before allowing it to create descendants.
// Job accounting includes exited descendants and all user/kernel thread time.
public sealed class PerfJob : IDisposable {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public int Faults, Total, Active, Terminated;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct CpuRate {
        public int Flags, Rate;
    }
    public sealed class Snapshot {
        public double cpuS, elapsedS;
        public int active, total, exitCode, threads;
        public int capHundredths;
        public long workingSet;
    }
    [DllImport("kernel32", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, int[] data, int length);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting data, int length,
        IntPtr returned);
    [DllImport("kernel32", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    private static extern bool QueryCpuRate(IntPtr job, int kind, out CpuRate data, int length, IntPtr returned);
    [DllImport("kernel32", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    private static extern bool QueryProcessList(IntPtr job, int kind, IntPtr data, int length, IntPtr returned);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(string image, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, int flags, IntPtr environment, string directory,
        ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32", SetLastError = true)]
    private static extern int ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32")]
    private static extern bool TerminateProcess(IntPtr process, int code);
    [DllImport("kernel32")]
    private static extern bool TerminateJobObject(IntPtr job, int code);
    [DllImport("kernel32")]
    private static extern bool CloseHandle(IntPtr handle);

    private readonly Stopwatch clock = new Stopwatch();
    private IntPtr job, process;
    private int capHundredths;

    private static void Check(bool ok, string operation) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    public PerfJob(string command, int cap) {
        job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero, "CreateJobObject");
        try {
            if (cap != 0) {
                // ENABLE | HARD_CAP; cap is in hundredths of machine-wide percent.
                Check(SetInformationJobObject(job, 15, new[] { 5, cap }, 8), "Set CPU hard cap");
                CpuRate rate;
                Check(QueryCpuRate(job, 15, out rate, 8, IntPtr.Zero), "Query CPU hard cap");
                if ((rate.Flags & 5) != 5 || rate.Rate != cap) throw new InvalidOperationException("CPU hard cap mismatch");
                capHundredths = rate.Rate;
            }
            var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)) };
            ProcessInfo info;
            Check(CreateProcess(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false,
                0x08000004, IntPtr.Zero, null, ref startup, out info), "CreateProcess suspended");
            process = info.Process;
            try {
                Check(AssignProcessToJobObject(job, process), "AssignProcessToJobObject");
                clock.Start();
                Check(ResumeThread(info.Thread) != -1, "ResumeThread");
            } finally { CloseHandle(info.Thread); }
        } catch {
            if (process != IntPtr.Zero) TerminateProcess(process, 1);
            Dispose();
            throw;
        }
    }

    public Snapshot Sample() {
        Accounting data;
        Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero),
            "Query job accounting");
        var sample = new Snapshot {
            cpuS = (data.User + data.Kernel) / 10000000.0, elapsedS = clock.Elapsed.TotalSeconds,
            active = data.Active, total = data.Total, capHundredths = capHundredths,
        };
        Check(GetExitCodeProcess(process, out sample.exitCode), "GetExitCodeProcess");
        int size = 8 + 1024 * IntPtr.Size;
        IntPtr list = Marshal.AllocHGlobal(size);
        try {
            Check(QueryProcessList(job, 3, list, size, IntPtr.Zero), "Query job PID list");
            for (int i = 0; i < Marshal.ReadInt32(list, 4); i++) {
                int pid = Marshal.ReadIntPtr(list, 8 + i * IntPtr.Size).ToInt32();
                try {
                    using (var member = Process.GetProcessById(pid)) {
                        sample.threads += member.Threads.Count;
                        sample.workingSet += member.WorkingSet64;
                    }
                } catch (ArgumentException) { /* Exited during sampling. */ }
                  catch (InvalidOperationException) { /* Exited during sampling. */ }
                  catch (Win32Exception) { /* Sandboxed or exited during sampling. */ }
            }
        } finally { Marshal.FreeHGlobal(list); }
        return sample;
    }

    public void Dispose() {
        if (job != IntPtr.Zero) {
            TerminateJobObject(job, 1);
            CloseHandle(job);
            job = IntPtr.Zero;
        }
        if (process != IntPtr.Zero) {
            CloseHandle(process);
            process = IntPtr.Zero;
        }
    }
}
