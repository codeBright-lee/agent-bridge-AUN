Set shell = CreateObject("WScript.Shell")
Set fileSystem = CreateObject("Scripting.FileSystemObject")
scriptPath = fileSystem.BuildPath(fileSystem.GetParentFolderName(WScript.ScriptFullName), "msi-maintenance.ps1")
operation = "setup"
If WScript.Arguments.Count > 0 Then
  If WScript.Arguments(0) = "modify" Then operation = "modify"
End If
shell.Run "powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptPath & """ -Operation " & operation, 0, False
