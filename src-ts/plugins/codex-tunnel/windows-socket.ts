import { spawn } from "node:child_process";
import { Duplex, Readable, Writable } from "node:stream";

// Node 在 Windows 将 path 当作命名管道；系统 .NET 转发真实 AF_UNIX 字节，绝不运行 Codex。
const relayScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
Add-Type @'
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
public static class MabCodexSocket {
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr sa, uint mode, uint flags, IntPtr template);
 [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int kind, out AttributeTag data, uint size);
 [StructLayout(LayoutKind.Sequential)] struct AttributeTag { public uint Attributes, Tag; }
 [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
 [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
 [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, out uint value, uint size, out uint returned);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 class UnixPoint : EndPoint {
  readonly byte[] path;
  public UnixPoint(string value) { path=Encoding.UTF8.GetBytes(value); if(path.Length>=108) throw new IOException("CODEX_SOCKET_PATH_TOO_LONG"); }
  public override AddressFamily AddressFamily { get { return AddressFamily.Unix; } }
  public override SocketAddress Serialize() { var addr=new SocketAddress(AddressFamily.Unix,110); for(int i=0;i<path.Length;i++)addr[i+2]=path[i]; return addr; }
  public override EndPoint Create(SocketAddress addr) { return this; }
 }
 static void VerifyUser(uint pid) {
  IntPtr process=OpenProcess(0x1000,false,pid), token=IntPtr.Zero;
  if(process==IntPtr.Zero)throw new IOException("CODEX_PEER_PROCESS_UNAVAILABLE:"+Marshal.GetLastWin32Error());
  try {
   if(!OpenProcessToken(process,8,out token))throw new IOException("CODEX_PEER_TOKEN_UNAVAILABLE");
   using(var peer=new WindowsIdentity(token)) using(var current=WindowsIdentity.GetCurrent()) {
    uint elevated, count, ownElevated;
    if(!GetTokenInformation(token,20,out elevated,4,out count) || !GetTokenInformation(current.Token,20,out ownElevated,4,out count))throw new IOException("CODEX_TOKEN_CHECK_FAILED");
    if(!peer.User.Equals(current.User) || elevated!=0 || ownElevated!=0)throw new IOException("CODEX_PEER_IDENTITY_MISMATCH");
   }
  } finally { if(token!=IntPtr.Zero)CloseHandle(token);CloseHandle(process); }
 }
 public static void Run(string path, int terminalPid) { RunAsync(path,terminalPid).GetAwaiter().GetResult(); }
 static async Task RunAsync(string path, int terminalPid) {
  var parent=Path.GetDirectoryName(Path.GetFullPath(path));
  using(var pin=CreateFile(parent,0x20081,3,IntPtr.Zero,3,0x02200000,IntPtr.Zero)) {
   AttributeTag info;
   if(pin.IsInvalid) { var error=Marshal.GetLastWin32Error(); throw new IOException(error==2 || error==3 ? "CODEX_SOCKET_DIRECTORY_MISSING" : "CODEX_SOCKET_DIRECTORY_UNTRUSTED"); }
   if(!GetFileInformationByHandleEx(pin,9,out info,8) || (info.Attributes&0x410)!=0x10)throw new IOException("CODEX_SOCKET_DIRECTORY_UNTRUSTED");
   var acl=new DirectoryInfo(parent).GetAccessControl(AccessControlSections.Owner|AccessControlSections.Access);
   var rules=acl.GetAccessRules(true,true,typeof(SecurityIdentifier));
   using(var current=WindowsIdentity.GetCurrent()) {
    if(!acl.AreAccessRulesProtected || !acl.GetOwner(typeof(SecurityIdentifier)).Equals(current.User) || rules.Count!=1)throw new IOException("CODEX_SOCKET_ACL_UNTRUSTED");
    var rule=(FileSystemAccessRule)rules[0];
    if(!rule.IdentityReference.Equals(current.User) || rule.AccessControlType!=AccessControlType.Allow || rule.FileSystemRights!=FileSystemRights.FullControl || rule.InheritanceFlags!=(InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit) || rule.PropagationFlags!=PropagationFlags.None)throw new IOException("CODEX_SOCKET_ACL_UNTRUSTED");
   }
   using(var socket=new Socket(AddressFamily.Unix,SocketType.Stream,ProtocolType.Unspecified)) {
    try { socket.Connect(new UnixPoint(path)); }
    catch(SocketException error) { if(error.SocketErrorCode==SocketError.ConnectionRefused || error.SocketErrorCode==SocketError.AddressNotAvailable)throw new IOException("CODEX_SOCKET_UNAVAILABLE",error); throw; }
    var output=new byte[4]; socket.IOControl(unchecked((int)0x58000100),null,output);
    uint peerPid=BitConverter.ToUInt32(output,0); VerifyUser(peerPid);
    long terminalStart=0;
    if(terminalPid>0) { VerifyUser((uint)terminalPid); var terminal=Process.GetProcessById(terminalPid); if(terminal.ProcessName!="codex")throw new IOException("CODEX_TERMINAL_PROCESS_MISMATCH");terminalStart=terminal.StartTime.ToUniversalTime().Ticks; }
    var peer=Process.GetProcessById((int)peerPid);
    Console.Error.WriteLine("MAB_SOCKET_READY:"+peerPid+":"+peer.StartTime.ToUniversalTime().Ticks+":"+terminalPid+":"+terminalStart);
    using(var network=new NetworkStream(socket,false)) {
     var read=network.CopyToAsync(Console.OpenStandardOutput());
     var write=Console.OpenStandardInput().CopyToAsync(network);
     while(!read.IsCompleted && !write.IsCompleted) {
      await Task.WhenAny(read,write,Task.Delay(1000));
      if(terminalPid>0) { var terminal=Process.GetProcessById(terminalPid); if(terminal.HasExited || terminal.StartTime.ToUniversalTime().Ticks!=terminalStart)throw new IOException("CODEX_TERMINAL_EXITED"); }
     }
     await (read.IsCompleted ? read : write);
    }
   }
  }
 }
}
'@
[MabCodexSocket]::Run($env:MAB_CODEX_SOCKET, [int]$env:MAB_CODEX_TERMINAL_PID)
} catch { $socketFailure=$_.Exception;while($socketFailure.InnerException -and $socketFailure.Message -notmatch 'CODEX_'){$socketFailure=$socketFailure.InnerException};[Console]::Error.WriteLine('MAB_SOCKET_ERROR:' + $socketFailure.Message); exit 1 }
`;

export function connectWindowsSocket(socketPath: string, terminalPid?: number): Promise<{ stream: Duplex; identity: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(relayScript, "utf16le").toString("base64")], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MAB_CODEX_SOCKET: socketPath, MAB_CODEX_TERMINAL_PID: String(terminalPid ?? 0) },
    });
    const stream = Duplex.from({ readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) });
    // 连接失败发生在调用方安装监听之前，始终保留内部错误监听。
    stream.on("error", () => {});
    let buffer = "", ready = false;
    const fail = (error: Error) => { if (!ready) reject(error); stream.destroy(error); child.kill(); clearTimeout(timer); };
    const timer = setTimeout(() => fail(new Error("CODEX_SOCKET_CONNECT_TIMEOUT：Windows Codex socket 连接超时")), 15_000);
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`CODEX_SOCKET_CLOSED：Windows socket 转发已退出（${code}）`)));
    stream.once("close", () => { clearTimeout(timer); child.kill(); });
    child.stderr.on("data", chunk => {
      buffer += chunk.toString();
      for (let end; (end = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
        if (line.startsWith("MAB_SOCKET_READY:")) { ready = true; clearTimeout(timer); resolve({ stream, identity: line.slice(17) }); }
        else if (line.startsWith("MAB_SOCKET_ERROR:")) fail(new Error(line.slice(17)));
      }
      if (buffer.length > 8192) fail(new Error("CODEX_SOCKET_HELPER_FAILED：Windows socket 转发初始化失败"));
    });
  });
}
