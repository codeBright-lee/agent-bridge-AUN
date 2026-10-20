import assert from "node:assert/strict";
import test from "node:test";
import { decodeQwenDataImage, normalizeQwenImageUrl } from "../src-ts/plugins/qwenwork/cdp-client";
import { detectImageContentType } from "../src-ts/attachments";

test("千问图片链接兼容编码的 Windows 路径并拒绝远端文件地址", () => {
  assert.equal(normalizeQwenImageUrl("file://D:%5Cwork%5C%E7%8C%AB.jpg"), "file:///D:/work/%E7%8C%AB.jpg");
  for (const value of ["file://server/share/a.jpg", "file:////server/share/a.jpg", "https://example.com/a.jpg", "file:///tmp/a.jpg?x=1", "file:///%2fserver/a.jpg"]) assert.equal(normalizeQwenImageUrl(value), undefined, value);
});

test("图片附件按实际字节识别类型，文本或伪装扩展名不会发送", () => {
  assert.equal(detectImageContentType(new Uint8Array([255, 216, 255, 1])), "image/jpeg");
  assert.equal(detectImageContentType(new TextEncoder().encode("不是图片")), undefined);
});

test("解析千问展开后的 data 图片并校验真实字节", () => {
  const image = decodeQwenDataImage(`data:image/jpeg;base64,${Buffer.from([255, 216, 255, 1]).toString("base64")}`);
  assert.equal(image?.contentType, "image/jpeg");
  assert.deepEqual([...image!.data], [255, 216, 255, 1]);
  assert.equal(decodeQwenDataImage("data:image/jpeg;base64,bm90LWltYWdl"), undefined);
});
