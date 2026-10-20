export interface DoubaoUploadedAttachment {
  type: "image" | "file";
  fileName: string;
  fileKey: string;
  localKey: string;
  size: number;
  status?: string;
  parseState?: number;
  imageWidth?: number;
  imageHeight?: number;
}

// 原生上传状态保存在附件区的 React 属性中，避免复刻平台私有上传签名。
export const uploadStateScript = `() => {
  const area = document.querySelector('[data-testid=attachment_area]');
  let fiber = area?.[Object.keys(area).find(key => key.startsWith('__reactFiber'))];
  while (fiber) {
    if (Array.isArray(fiber.memoizedProps?.attachmentStates)) return fiber.memoizedProps.attachmentStates;
    fiber = fiber.return;
  }
  return [];
}`;

export function buildUploadInjection(items: { name: string; uploadName: string; type: string; size: number; base64: string }[]): string {
  return `(() => {
    const editor = document.querySelector('[contenteditable=true]');
    if (!editor) return '未找到豆包输入区';
    if (editor.textContent.trim() || document.querySelector('[data-testid=attachment_area]')) return '豆包存在未发送草稿，请先处理草稿';
    const input = document.querySelector('input[type=file][data-testid=upload-file-input]');
    if (!input) return '未找到豆包原生附件上传入口';
    const transfer = new DataTransfer();
    for (const item of ${JSON.stringify(items)}) {
      const bytes = Uint8Array.from(atob(item.base64), char => char.charCodeAt(0));
      transfer.items.add(new File([bytes], item.uploadName, { type: item.type }));
    }
    Object.defineProperty(input, 'files', { value: transfer.files, configurable: true });
    try { input.dispatchEvent(new Event('change', { bubbles: true })); }
    finally { delete input.files; }
    return 'started';
  })()`;
}

// 唯一文件名前缀限定清理范围，用户上传的新附件不会被删除。
export const cleanupUploadScript = `(names) => {
  const states = (${uploadStateScript})();
  const area = document.querySelector('[data-testid=attachment_area]');
  const buttons = area?.querySelectorAll('[data-testid=attachment-delete-btn], [data-testid=message_nested_content_file_delete]') || [];
  for (let index = states.length - 1; index >= 0; index--) {
    if (names.includes(states[index].fileName)) buttons[index]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }
  return 'cleaned';
}`;
