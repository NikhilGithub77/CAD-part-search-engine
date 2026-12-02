# Opens a native Windows "Browse For Folder" dialog and writes the chosen
# absolute path to stdout (empty if the user cancels). Run with -STA.
#
# Multi-monitor: the dialog is placed on the SAME display as the app window
# (the foreground window that triggered this), not always the primary display.
# We do this by putting the hidden owner form at the center of that monitor —
# the folder dialog centers on its owner, so it lands on the right screen.
Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null

# P/Invoke just GetForegroundWindow so we can find which monitor the app is on.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class FgWin {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@

$hwnd = [FgWin]::GetForegroundWindow()
$screen = if ($hwnd -ne [IntPtr]::Zero) {
    [System.Windows.Forms.Screen]::FromHandle($hwnd)
} else {
    [System.Windows.Forms.Screen]::PrimaryScreen
}
$wa = $screen.WorkingArea

# A tiny, invisible, top-most owner centered on the target monitor.
$owner = New-Object System.Windows.Forms.Form
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$owner.ShowInTaskbar = $false
$owner.TopMost = $true
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Location = New-Object System.Drawing.Point(
    [int]($wa.X + $wa.Width / 2),
    [int]($wa.Y + $wa.Height / 2)
)
$owner.Opacity = 0
$owner.Show()

$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = "Select the Creo assembly folder to index"
$dlg.ShowNewFolderButton = $false

$result = $dlg.ShowDialog($owner)
$owner.Dispose()

if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write($dlg.SelectedPath)
}
