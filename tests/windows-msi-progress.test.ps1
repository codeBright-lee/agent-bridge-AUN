param(
    [Parameter(Mandatory=$true)][string]$Msi,
    [string]$Helper = (Join-Path $PSScriptRoot '..\installer\native\msi-progress.dll')
)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class MsiProgressTest {
    delegate int UiRecord(IntPtr context, uint type, uint record);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint Run(uint session);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr LoadLibrary(string file);
    [DllImport("kernel32.dll")] static extern IntPtr GetProcAddress(IntPtr module, string name);
    [DllImport("kernel32.dll")] static extern bool FreeLibrary(IntPtr module);
    [DllImport("msi.dll", CharSet=CharSet.Unicode)] static extern uint MsiOpenPackageEx(string path, uint options, out uint session);
    [DllImport("msi.dll", CharSet=CharSet.Unicode)] static extern uint MsiSetProperty(uint session, string name, string value);
    [DllImport("msi.dll", CharSet=CharSet.Unicode)] static extern uint MsiRecordGetString(uint record, uint field, StringBuilder text, ref uint length);
    [DllImport("msi.dll")] static extern int MsiRecordGetInteger(uint record, uint field);
    [DllImport("msi.dll")] static extern uint MsiCloseHandle(uint handle);
    [DllImport("msi.dll")] static extern uint MsiSetInternalUI(uint level, IntPtr owner);
    [DllImport("msi.dll")] static extern uint MsiSetExternalUIRecord(UiRecord handler, uint filter, IntPtr context, out IntPtr previous);
    public static void Check(string msi, string helper) {
        var module=LoadLibrary(helper); if(module==IntPtr.Zero) throw new Exception("无法加载 MSI 进度 DLL");
        uint session=0; uint oldUI=MsiSetInternalUI(2,IntPtr.Zero);
        var lines=new List<string>(); var advances=new List<int>(); bool cancel=false; IntPtr previous;
        UiRecord callback=(context,type,record)=> {
            if((type&0xff000000)==0x0a000000) {
                int operation=MsiRecordGetInteger(record,1), value=MsiRecordGetInteger(record,2);
                if(operation==0) advances.Add(-value); else if(operation==2) advances.Add(value);
                return 0;
            }
            var text=new StringBuilder(65536); uint length=(uint)text.Capacity;
            MsiRecordGetString(record,1,text,ref length); lines.Add(text.ToString()); return cancel?2:0;
        };
        try {
            uint code=MsiOpenPackageEx(msi,1,out session); if(code!=0) throw new Exception("打开隔离 MSI 会话失败："+code);
            if(MsiSetExternalUIRecord(callback,0x600,IntPtr.Zero,out previous)!=0) throw new Exception("无法登记 MSI 进度监听");
            var run=(Run)Marshal.GetDelegateForFunctionPointer(GetProcAddress(module,"RunWithProgress"),typeof(Run));
            string ps=Environment.GetFolderPath(Environment.SpecialFolder.System)+"\\WindowsPowerShell\\v1.0\\powershell.exe";
            string prefix="\""+ps+"\" -NoProfile -NonInteractive -EncodedCommand ";
            string progress="[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::WriteLine('BRIDGE_DOWNLOAD_PROGRESS:0');[Console]::WriteLine('BRIDGE_DOWNLOAD_PROGRESS:500');[Console]::WriteLine('桌面.tgz | 已下载 1.0 MB / 2.0 MB | 速度 512.0 KB/s');[Console]::WriteLine('BRIDGE_DOWNLOAD_PROGRESS:1000');Start-Sleep -Milliseconds 200;[Console]::WriteLine('下载完成');exit ";
            foreach(uint expected in new uint[]{0,1603,1602}) {
                lines.Clear(); advances.Clear(); cancel=expected==1602;
                string command=prefix+Convert.ToBase64String(Encoding.Unicode.GetBytes(progress+(expected==1603?"7":"0")));
                if(MsiSetProperty(session,"CustomActionData",command)!=0) throw new Exception("设置下载命令失败");
                uint result=run(session);
                if(result!=expected || !lines.Exists(x=>x.Contains("桌面.tgz | 已下载 1.0 MB / 2.0 MB | 速度 512.0 KB/s"))) throw new Exception("MSI 实时转发、退出码或取消验证失败："+result+" / "+String.Join(";",lines));
                if(!advances.Contains(-1000) || !advances.Contains(500) || lines.Exists(x=>x.StartsWith("BRIDGE_DOWNLOAD_PROGRESS:"))) throw new Exception("下载比例未驱动 MSI 进度条");
            }
        } finally {
            MsiSetExternalUIRecord(null,0,IntPtr.Zero,out previous);
            if(session!=0) MsiCloseHandle(session); MsiSetInternalUI(oldUI,IntPtr.Zero); FreeLibrary(module);
            GC.KeepAlive(callback);
        }
    }
}
'@
[MsiProgressTest]::Check((Resolve-Path -LiteralPath $Msi).Path,(Resolve-Path -LiteralPath $Helper).Path)
Write-Output 'MSI 实时下载转发、中文、失败和取消验证通过'
