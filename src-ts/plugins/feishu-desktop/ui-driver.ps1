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
    RequireForeground(window);
    uint pid; uint thread=GetWindowThreadProcessId(window,out pid); var info=new Gui(); info.size=Marshal.SizeOf(typeof(Gui));
    if(pid!=expectedPid || !GetGUIThreadInfo(thread,ref info) || info.focus==IntPtr.Zero) throw new Exception("飞书键盘焦点不可用");
    GetWindowThreadProcessId(info.focus,out pid);
    if(pid!=expectedPid) throw new Exception("键盘焦点不属于飞书");
    return info.focus;
  }
  public static void RequireForeground(IntPtr window) {
    if(GetForegroundWindow()!=window) throw new Exception("飞书桌面不在前台，停止输入以避免打断其他窗口");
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
    $ids -contains $_.Current.ProcessId -and $_.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $_.Current.Name -eq '飞书'
  })
  if ($windows.Count -ne 1) { throw '未找到唯一的飞书桌面窗口，请保持桌面解锁和飞书登录' }
  return $windows[0]
}

function Get-Document($window) {
  $docs = @(Children $window | Where-Object {
    if ($_.Current.ControlType -ne [System.Windows.Automation.ControlType]::Document) { return $false }
    try { return $_.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value -match '^ahalet://doubao-chat/feishu-main(?:[/?#]|$)' } catch { return $false }
  })
  if ($docs.Count -ne 1) { throw '未找到唯一的豆包工作页面' }
  return $docs[0]
}

# 布局只包含受限 UIA 属性，不接受脚本、坐标或运行时节点编号。
function Match-Attributes($element, $attributes) {
  if (-not $attributes -or @($attributes.PSObject.Properties).Count -eq 0) { throw 'UIA 布局缺少属性' }
  foreach ($property in $attributes.PSObject.Properties) {
    $actual = switch ($property.Name) {
      'uia-automation-id' { [string]$element.Current.AutomationId }
      'uia-control-type' { [string]$element.Current.ControlType.ProgrammaticName.Split('.')[-1] }
      'uia-name' { [string]$element.Current.Name }
      'uia-class-name' { [string]$element.Current.ClassName }
      default { throw 'UIA 布局包含不支持的属性' }
    }
    if ($actual -cne [string]$property.Value) { return $false }
  }
  return $true
}

function Find-LayoutControl($root, $descriptor) {
  if (-not $descriptor) { throw '缺少 UIA 控件描述' }
  if ($descriptor.tag -or $descriptor.classTokens -or @($descriptor.PSObject.Properties.Name | Where-Object { $_ -notin @('attributes','ancestor') }).Count) { throw 'UIA 控件描述格式无效' }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  foreach ($element in (Children $root)) {
    if (-not (Match-Attributes $element $descriptor.attributes)) { continue }
    if ($descriptor.ancestor) {
      $parent = $walker.GetParent($element)
      $matched = $false
      while ($parent -and ($parent.GetRuntimeId() -join '.') -ne ($root.GetRuntimeId() -join '.')) {
        if (Match-Attributes $parent $descriptor.ancestor.attributes) { $matched = $true; break }
        $parent = $walker.GetParent($parent)
      }
      if (-not $matched) { continue }
    }
    $element
  }
}

function Describe-Control($element) {
  $attributes = @{'uia-control-type'=[string]$element.Current.ControlType.ProgrammaticName.Split('.')[-1]}
  if ($element.Current.AutomationId) { $attributes['uia-automation-id'] = [string]$element.Current.AutomationId }
  elseif ($element.Current.ClassName) { $attributes['uia-class-name'] = [string]$element.Current.ClassName }
  else { $attributes['uia-name'] = [string]$element.Current.Name }
  return @{attributes=$attributes}
}

function Get-Editor($doc) {
  $editors = if ($script:layoutControls -and $script:layoutControls.input) { @(Find-LayoutControl $doc $script:layoutControls.input) } else { @(Children $doc | Where-Object { $_.Current.ClassName -match '(^| )ProseMirror( |$)' }) }
  if ($editors.Count -ne 1) { throw '未找到唯一的豆包工作输入框' }
  return $editors[0]
}

function Get-NewButtons($doc) {
  if ($script:layoutControls -and $script:layoutControls.'new-session') { return @(Find-LayoutControl $doc $script:layoutControls.'new-session') }
  return @(Children $doc | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -eq '新工作任务 Ctrl J' })
}

function Inspect-Layout($window, $probe) {
  $doc = Get-Document $window
  $snapshot = Snapshot $window
  Require-Idle $snapshot
  $editor = Get-Editor $doc
  $buttons = @(Get-NewButtons $doc)
  if ($buttons.Count -ne 1) { throw '未找到唯一的新工作任务按钮' }
  if ($editor.Current.IsOffscreen -or -not $editor.Current.IsEnabled -or $buttons[0].Current.IsOffscreen -or -not $buttons[0].Current.IsEnabled) { throw '飞书布局控件不可交互' }
  if ($probe) {
    $snapshot.layoutProbe = @{ok=$true;reason='飞书窗口、页面、空闲及唯一控件只读检查通过';controls=@{input=@{matches=1;visible=$true;blocked=$false};'new-session'=@{matches=1;visible=$true;blocked=$false}}}
  } else {
    $snapshot.layoutControls = @{input=(Describe-Control $editor);'new-session'=(Describe-Control $buttons[0])}
  }
  return $snapshot
}

function Editor-Text($editor) {
  $text = $editor.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText(-1)
  $placeholder = '发消息或创建任务... / 使用技能 @ 添加资料'
  if ($text.Trim() -eq $placeholder) { $text = '' }
  # 飞书 8.6 在输入法事件后可能暂时不刷新编辑器的 TextPattern，
  # 但会先把实际文字暴露为子 Text 控件；优先使用该控件避免误判为未输入。
  $childrenText = @(Children $editor | Where-Object {
    $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and
      $_.Current.Name -and $_.Current.Name -ne "`r" -and $_.Current.Name -ne "`n" -and
      $_.Current.Name -ne $placeholder
  } | ForEach-Object { [string]$_.Current.Name }) -join ''
  if ($childrenText.Trim()) { $text = $childrenText }
  return $text.TrimEnd("`r","`n").Replace("`r`n","`n").Replace("`r","`n")
}

function Invoke-Control($element) {
  $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Open-Entry($window) {
  $tabs = @(Children $window | Where-Object { $_.Current.Name -eq '豆包工作' -and $_.Current.ClassName -eq 'TabButton' })
  if ($tabs.Count -ne 1) { throw '未找到唯一的飞书“豆包工作”侧栏入口' }
  $tabs[0].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
  return (Wait-Snapshot $window)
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
    } elseif ($current.ControlType -in @([System.Windows.Automation.ControlType]::Text,[System.Windows.Automation.ControlType]::ListItem)) {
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

function Wait-Snapshot($window) {
  # 页面切换时辅助功能树可能被重新创建，每次重取页面和输入框。
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  $lastError = ''
  do {
    try { return (Snapshot $window) } catch { $lastError = $_.Exception.Message }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $deadline)
  throw ('等待豆包工作页面就绪超时：' + $lastError)
}

function Run($request) {
  $window = Get-Window
  $script:layoutControls = $request.layoutControls
  if ($request.operation -eq 'inspect-layout') { $script:layoutControls = $null; return (Inspect-Layout $window $false) }
  if ($request.operation -eq 'probe-layout') {
    if (-not $script:layoutControls.input -or -not $script:layoutControls.'new-session') { throw '飞书布局缺少输入或新建控件' }
    return (Inspect-Layout $window $true)
  }
  if ($request.operation -eq 'open') { return (Open-Entry $window) }
  if ($request.operation -eq 'snapshot') { return (Wait-Snapshot $window) }
  if ($request.operation -eq 'new') {
    $previous = Open-Entry $window
    Require-Idle $previous
    $doc = Get-Document $window
    $buttons = @(Get-NewButtons $doc)
    if ($buttons.Count -ne 1) { throw '未找到唯一的新工作任务按钮' }
    Invoke-Control $buttons[0]
    for ($i=0; $i -lt 40; $i++) {
      Start-Sleep -Milliseconds 200
      try { $snapshot = Snapshot $window } catch { continue }
      # 空白新任务在提交首条消息后才分配原生 ID。
      if (-not $snapshot.editorText -and -not $snapshot.busy -and $snapshot.nodes.Count -eq 0 -and (-not $snapshot.sessionId -or $snapshot.sessionId -ne $previous.sessionId)) { return $snapshot }
    }
    throw '豆包工作没有切换到空白新任务，未发送消息'
  }
  if ($request.operation -eq 'switch') {
    if ($request.sessionId -notmatch '^\d{1,32}$') { throw '飞书原生会话 ID 无效' }
    $snapshot = Open-Entry $window
    Require-Idle $snapshot
    $doc = Get-Document $window
    if ($snapshot.sessionId -ne $request.sessionId) {
      $items = @(Children $doc | Where-Object { $_.Current.AutomationId -eq ('conversation_' + $request.sessionId) })
      if ($items.Count -ne 1) { throw '目标会话不在豆包工作已加载的列表中，未发送消息' }
      Invoke-Control $items[0]
      for ($i=0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 200
        try { $snapshot = Snapshot $window } catch { continue }
        if ($snapshot.sessionId -eq $request.sessionId) { break }
      }
    }
    if ($snapshot.sessionId -ne $request.sessionId) { throw '豆包工作未切换到指定会话，未发送消息' }
    return $snapshot
  }
  if ($request.operation -ne 'submit') { throw '不支持的飞书桌面操作' }
  if ($request.task -isnot [string] -or -not $request.task.Trim() -or $request.task.Length -gt 20000) { throw '任务需为 1 至 20,000 字符的文本' }
  $before = Snapshot $window
  Require-Idle $before
  if ($before.key -ne $request.expectedKey -or $before.sessionId -ne $request.sessionId) { throw '飞书页面或会话已变化，未发送消息' }
  [MabFeishuNative]::RequireForeground([IntPtr]$window.Current.NativeWindowHandle)
  $editor = Get-Editor (Get-Document $window)
  $editor.SetFocus()
  Start-Sleep -Milliseconds 120
  if (-not $editor.Current.HasKeyboardFocus) { throw '无法聚焦豆包工作输入框' }
  $null = [MabFeishuNative]::Focus([IntPtr]$window.Current.NativeWindowHandle,[uint32]$window.Current.ProcessId)
  [MabFeishuNative]::Text([IntPtr]$window.Current.NativeWindowHandle,[uint32]$window.Current.ProcessId,$request.task)
  $expectedText = $request.task.Replace("`r`n","`n").Replace("`r","`n")
  $readback = ''
  # 飞书 8.6 的 UIA 树在 Unicode 输入后可能延迟约半秒更新，短暂空值不代表输入失败。
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 100
    $readback = Editor-Text $editor
    if ($readback -eq $expectedText) { break }
  }
  if ($readback -ne $expectedText) { throw '任务输入回读不一致，未提交消息，请检查保留的草稿' }
  if (-not $editor.Current.HasKeyboardFocus) { throw '提交前输入框焦点变化，保留草稿' }
  # 按下回车后即保守认定已提交，任何后续错误均不得自动重发。
  $script:submitted = $true
  [MabFeishuNative]::Enter([IntPtr]$window.Current.NativeWindowHandle,[uint32]$window.Current.ProcessId)
  Start-Sleep -Milliseconds 150
  $after = Wait-Snapshot $window
  $after.submitted = $true
  return $after
}

try {
  $request = [Console]::In.ReadLine() | ConvertFrom-Json
  $result = Run $request
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $result -Depth 10 -Compress))
} catch {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ok=$false;error=$_.Exception.Message;submitted=$script:submitted} -Compress))
}
