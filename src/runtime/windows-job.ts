/** Windows job object limited to this short-lived PowerShell process and its
 * descendants. The job has one non-inheritable handle, closed by Windows on
 * shell exit (including TerminateProcess). No PID search or system-wide kill.
 * The fixed bootstrap runs outside the workspace. Only after successful job
 * assignment and a literal directory change is the approved script evaluated. */
export const windowsJob = String.raw`
$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $workspace = [Console]::In.ReadLine()
  $command = [Console]::In.ReadToEnd()
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class OpenCommsJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Limits;
        public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", ExactSpelling=true)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")]
    private static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll")]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    public static void Join() {
        const uint KillOnJobClose = 0x2000;
        const int JobObjectExtendedLimitInformation = 9;
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        var info = new ExtendedLimits();
        info.Limits.Flags = KillOnJobClose;
        if (job == IntPtr.Zero ||
            !SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(info)) ||
            !AssignProcessToJobObject(job, GetCurrentProcess()))
            throw new InvalidOperationException();
        // This process is itself a member. Keep the raw handle open until exit.
    }
}
'@
  [OpenCommsJob]::Join()
} catch {
  [Console]::Error.WriteLine('Unable to isolate the command in a Windows job. The command did not run.')
  exit 125
}
# Execute the approved text unchanged in a fresh in-process runspace in this
# job. An appended check is skipped by return, and & reports invocation success.
$session = [runspacefactory]::CreateRunspace($Host)
try {
  # Match powershell.exe for apartment-bound COM, WPF and WinForms calls.
  # Keep the location, asynchronous command and status probe on this STA.
  $session.ApartmentState = 'STA'
  $session.ThreadOptions = 'ReuseThread'
  $session.Open()
  try {
    $location = $session.CreatePipeline()
    $location.Commands.Add('Set-Location')
    $location.Commands[0].Parameters.Add('LiteralPath', $workspace)
    $null = $location.Invoke()
    if ($location.HadErrors -or $session.SessionStateProxy.Path.CurrentLocation.ProviderPath -ne $workspace) {
      throw 'Directory mismatch'
    }
    [Environment]::CurrentDirectory = $workspace
  } catch {
    [Console]::Error.WriteLine('Unable to select the exact workspace. The command did not run.')
    exit 125
  } finally {
    if ($location) { $location.Dispose() }
  }
  # A history-enabled pipeline retains its final status for the next command.
  # This history is local to this one runspace. No profile or history file.
  $pipeline = $session.CreatePipeline($command, $true)
  $pipeline.Commands[0].MergeMyResults('Error', 'Output')
  $pipeline.Commands.Add('Out-Default')
  # Closed input matches -Command even for a named process block. A synchronous
  # Invoke() without input would instead supply one synthetic record.
  $pipeline.InvokeAsync()
  $pipeline.Input.Close()
  $null = $pipeline.Output.ReadToEnd()
  if ($pipeline.PipelineStateInfo.State -eq 'Failed') { throw $pipeline.PipelineStateInfo.Reason }
  $probe = $session.CreatePipeline('$global:?', $false)
  $succeeded = $probe.Invoke()[0]
} finally {
  if ($probe) { $probe.Dispose() }
  if ($pipeline) { $pipeline.Dispose() }
  $session.Dispose()
}
# Signal failure via the final pipeline. Another explicit exit here would
# override a code the approved command already supplied to the console host.
if (!$succeeded) { Write-Error 'Command failed.' -ErrorAction Ignore }
`
