# 本脚本由桌面会话内的守护进程启动；标准输入和输出各承载一个 JSON 对象。
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MabFeishuNative {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct Gui {
    public int size; public uint flags; public IntPtr active, focus, capture, menu, move, caret; public Rect rect;
  }
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", SetLastError=true)] static extern bool GetGUIThreadInfo(uint thread, ref Gui info);
  [StructLayout(LayoutKind.Sequential)] struct KeyboardInput { public ushort key, scan; public uint flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int x, y; public uint data, flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct InputUnion {
    [FieldOffset(0)] public KeyboardInput keyboard;
    [FieldOffset(0)] public MouseInput mouse;
  }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public InputUnion value; }
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, Input[] inputs, int size);
  const uint Keyboard = 1, KeyUp = 2, Unicode = 4;
  public static IntPtr Focus(IntPtr window, uint expectedPid) {
    if(GetForegroundWindow()!=window) throw new Exception("飞书桌面未处于前台，请先切回飞书");
    uint pid; uint thread=GetWindowThreadProcessId(window,out pid); var info=new Gui(); info.size=Marshal.SizeOf(typeof(Gui));
    if(pid!=expectedPid || !GetGUIThreadInfo(thread,ref info) || info.focus==IntPtr.Zero) throw new Exception("飞书键盘焦点不可用");
    GetWindowThreadProcessId(info.focus,out pid);
    if(pid!=expectedPid) throw new Exception("键盘焦点不属于飞书");
    return info.focus;
  }
  static Input Key(ushort key, ushort scan, uint flags) {
    var value=new Input(); value.type=Keyboard; value.value.keyboard.key=key; value.value.keyboard.scan=scan; value.value.keyboard.flags=flags; return value;
  }
  static void Flush(IntPtr window,uint expectedPid,IntPtr expectedFocus,System.Collections.Generic.List<Input> inputs) {
    if(GetForegroundWindow()!=window || Focus(window,expectedPid)!=expectedFocus) throw new Exception("输入期间飞书焦点已变化，停止继续输入");
    var batch=inputs.ToArray();
    if(SendInput((uint)batch.Length,batch,Marshal.SizeOf(typeof(Input)))!=batch.Length) throw new Exception("飞书键盘输入失败："+Marshal.GetLastWin32Error());
    inputs.Clear();
  }
  public static void Text(IntPtr window,uint expectedPid,string text) {
    IntPtr focus=Focus(window,expectedPid);
    var inputs=new System.Collections.Generic.List<Input>();
    for(int i=0;i<text.Length;i++) {
      if(text[i]=='\r' || text[i]=='\n') {
        if(text[i]=='\r' && i+1<text.Length && text[i+1]=='\n') i++;
        inputs.Add(Key(0x10,0,0)); inputs.Add(Key(0x0d,0,0)); inputs.Add(Key(0x0d,0,KeyUp)); inputs.Add(Key(0x10,0,KeyUp));
      } else {
        inputs.Add(Key(0,(ushort)text[i],Unicode)); inputs.Add(Key(0,(ushort)text[i],Unicode|KeyUp));
      }
      if(inputs.Count>=32) Flush(window,expectedPid,focus,inputs);
    }
    if(inputs.Count>0) Flush(window,expectedPid,focus,inputs);
  }
  public static void Enter(IntPtr window,uint expectedPid) {
    IntPtr focus=Focus(window,expectedPid);
    var inputs=new[]{Key(0x0d,0,0),Key(0x0d,0,KeyUp)};
    Flush(window,expectedPid,focus,new System.Collections.Generic.List<Input>(inputs));
  }
}
'@
$script:submitted = $false

function Children($root) {
  return $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
}

function Get-Window {
  $ids = @(Get-Process Feishu -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  $windows = @([System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition) | Where-Object {
    $ids -contains $_.Current.ProcessId -and $_.Current.ClassName -eq 'Chrome_WidgetWin_1'
  })
  if ($windows.Count -ne 1) { throw '未找到唯一的飞书桌面窗口，请保持桌面解锁和飞书登录' }
  return $windows[0]
}

function Get-Document($window) {
  $docs = @(Children $window | Where-Object {
    if ($_.Current.ControlType -ne [System.Windows.Automation.ControlType]::Document) { return $false }
    try { return $_.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value -like 'ahalet://doubao-chat/feishu-main/*' } catch { return $false }
  })
  if ($docs.Count -ne 1) { throw '未找到唯一的豆包工作页面' }
  return $docs[0]
}

function Get-Editor($doc) {
  $editors = @(Children $doc | Where-Object { $_.Current.ClassName -match '(^| )ProseMirror( |$)' })
  if ($editors.Count -ne 1) { throw '未找到唯一的豆包工作输入框' }
  return $editors[0]
}

function Editor-Text($editor) {
  $text = $editor.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText(-1)
  if ($text.Trim() -eq '发消息或创建任务... / 使用技能 @ 添加资料') { return '' }
  return $text.TrimEnd("`r","`n").Replace("`r`n","`n").Replace("`r","`n")
}

function Invoke-Control($element) {
  $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Open-Entry($window) {
  $tabs = @(Children $window | Where-Object { $_.Current.Name -eq '豆包工作' -and $_.Current.ClassName -eq 'TabButton' })
  if ($tabs.Count -ne 1) { throw '未找到唯一的飞书“豆包工作”侧栏入口' }
  $tabs[0].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
  for ($i=0; $i -lt 20; $i++) {
    try { return (Get-Document $window) } catch { Start-Sleep -Milliseconds 200 }
  }
  throw '打开豆包工作页面超时'
}

function Snapshot($window) {
  $doc = Get-Document $window
  $url = $doc.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
  $session = ''
  if ($url -match '^ahalet://doubao-chat/feishu-main/(\d{1,32})(?:[?#]|$)') { $session = $Matches[1] }
  $messageAreas = @(Children $doc | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Group -and $_.Current.Name -eq 'doc_editor' -and $_.Current.AutomationId -ne 'input-engine-container' })
  if ($messageAreas.Count -gt 1) { throw '豆包工作消息列表不唯一' }
  $nodes = @()
  $busy = $false
  $messageElements = @()
  if ($messageAreas.Count -eq 1) { $messageElements = @(Children $messageAreas[0]) }
  foreach ($element in $messageElements) {
    $current = $element.Current
    $name = [string]$current.Name
    if ($current.ControlType -eq [System.Windows.Automation.ControlType]::Button) {
      $kind = 'button'
      if ($name -match '^停止|正在生成') { $busy = $true }
    } elseif ($current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
      if (-not $name) { continue }; $kind = 'text'
    } else { continue }
    $nodes += @{key=($element.GetRuntimeId() -join '.');kind=$kind;text=$name}
    if ($nodes.Count -gt 5000) { throw '豆包工作页面控件数量超限' }
  }
  $version = ''
  try { $version = (Get-Process -Id $window.Current.ProcessId).MainModule.FileVersionInfo.ProductVersion } catch {}
  return @{key=($doc.GetRuntimeId() -join '.');sessionId=$session;editorText=(Editor-Text (Get-Editor $doc));busy=$busy;nodes=$nodes;clientVersion=$version}
}

function Require-Idle($snapshot) {
  if ($snapshot.editorText -or $snapshot.busy) { throw '豆包工作有未发送草稿或正在执行任务' }
}

function Run($request) {
  $window = Get-Window
  if ($request.operation -eq 'open') { $null = Open-Entry $window; return (Snapshot $window) }
  if ($request.operation -eq 'snapshot') { return (Snapshot $window) }
  if ($request.operation -eq 'new') {
    $doc = Open-Entry $window
    $previous = Snapshot $window
    Require-Idle $previous
    $buttons = @(Children $doc | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -eq '新工作任务 Ctrl J' })
    if ($buttons.Count -ne 1) { throw '未找到唯一的新工作任务按钮' }
    Invoke-Control $buttons[0]
    for ($i=0; $i -lt 15; $i++) {
      Start-Sleep -Milliseconds 200
      $snapshot = Snapshot $window
      if (-not $previous.sessionId -or $snapshot.sessionId -ne $previous.sessionId) { break }
    }
    Require-Idle $snapshot
    if (-not $snapshot.sessionId) { throw '豆包工作新会话没有可识别的飞书会话 ID' }
    if ($previous.sessionId -and $snapshot.sessionId -eq $previous.sessionId) { throw '豆包工作没有切换到新会话' }
    return $snapshot
  }
  if ($request.operation -eq 'switch') {
    if ($request.sessionId -notmatch '^\d{1,32}$') { throw '飞书原生会话 ID 无效' }
    $doc = Open-Entry $window
    $snapshot = Snapshot $window
    Require-Idle $snapshot
    if ($snapshot.sessionId -ne $request.sessionId) {
      $items = @(Children $doc | Where-Object { $_.Current.AutomationId -eq ('conversation_' + $request.sessionId) })
      if ($items.Count -ne 1) { throw '目标会话不在豆包工作已加载的列表中，未发送消息' }
      Invoke-Control $items[0]
      Start-Sleep -Milliseconds 400
      $snapshot = Snapshot $window
    }
    if ($snapshot.sessionId -ne $request.sessionId) { throw '豆包工作未切换到指定会话，未发送消息' }
    return $snapshot
  }
  if ($request.operation -ne 'submit') { throw '不支持的飞书桌面操作' }
  if ($request.task -isnot [string] -or -not $request.task.Trim() -or $request.task.Length -gt 20000) { throw '任务需为 1 至 20,000 字符的文本' }
  $before = Snapshot $window
  Require-Idle $before
  if ($before.key -ne $request.expectedKey -or $before.sessionId -ne $request.sessionId) { throw '飞书页面或会话已变化，未发送消息' }
  $editor = Get-Editor (Get-Document $window)
  $editor.SetFocus()
  Start-Sleep -Milliseconds 120
  if (-not $editor.Current.HasKeyboardFocus) { throw '无法聚焦豆包工作输入框' }
  $null = [MabFeishuNative]::Focus([IntPtr]$window.Current.NativeWindowHandle,[uint32]$window.Current.ProcessId)
  [MabFeishuNative]::Text([IntPtr]$window.Current.NativeWindowHandle,[uint32]$window.Current.ProcessId,$request.task)
  Start-Sleep -Milliseconds 150
  if ((Editor-Text $editor) -ne $request.task.Replace("`r`n","`n").Replace("`r","`n")) { throw '任务输入回读不一致，未提交消息，请检查保留的草稿' }
  if (-not $editor.Current.HasKeyboardFocus) { throw '提交前输入框焦点变化，保留草稿' }
  # 按下回车后即保守认定已提交，任何后续错误均不得自动重发。
  $script:submitted = $true
  [MabFeishuNative]::Enter([IntPtr]$window.Current.NativeWindowHandle,[uint32]$window.Current.ProcessId)
  Start-Sleep -Milliseconds 150
  $after = Snapshot $window
  $after.submitted = $true
  return $after
}

try {
  $request = [Console]::In.ReadLine() | ConvertFrom-Json
  $result = Run $request
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $result -Depth 5 -Compress))
} catch {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ok=$false;error=$_.Exception.Message;submitted=$script:submitted} -Compress))
}
