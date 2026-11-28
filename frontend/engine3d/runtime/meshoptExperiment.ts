import { createMeshoptWorkerClient, type MeshoptPort } from "../core/meshoptWorkerClient.ts";
import { MESHOPT_INPUT } from "../core/meshoptProtocol.ts";

export function mountMeshoptExperiment(display: (name: string, bytes: ArrayBuffer) => void, invalidateDefault: () => void,
  closePreview: () => void) {
  const input = document.querySelector<HTMLInputElement>("#meshopt-file")!;
  const status = document.getElementById("meshopt-status")!;
  const close = document.querySelector<HTMLButtonElement>("#meshopt-close")!;
  const client = createMeshoptWorkerClient(() => {
    const worker = new Worker(new URL("../core/meshopt.worker.ts", import.meta.url), { type: "module" });
    const port: MeshoptPort = {
      onmessage: null, onerror: null, onmessageerror: null,
      postMessage: (message, transfer) => worker.postMessage(message, transfer),
      terminate: () => worker.terminate(),
    };
    worker.onmessage = (event) => port.onmessage?.(event);
    worker.onerror = (event) => { event.preventDefault(); port.onerror?.(); };
    worker.onmessageerror = () => port.onmessageerror?.();
    return port;
  });
  const details = input.closest("details")!;
  let reader: FileReader | null = null;
  function read(file: File) {
    const next = new FileReader();
    reader = next;
    return new Promise<ArrayBuffer>((resolve, reject) => {
      next.onload = () => resolve(next.result as ArrayBuffer);
      next.onerror = next.onabort = () => reject(new Error("无法读取实验模型。"));
      next.readAsArrayBuffer(file);
    }).finally(() => { if (reader === next) reader = null; });
  }
  let revision = 0;
  let showing = false;
  function cancel() {
    revision++;
    reader?.abort();
    reader = null;
    client.cancel();
    status.textContent = "";
    close.hidden = !showing;
  }
  function reset() {
    showing = false;
    cancel();
  }
  details.addEventListener("toggle", () => {
    if (!details.open) {
      if (showing) closePreview();
      else reset();
    }
  });
  close.addEventListener("click", () => {
    const wasShowing = showing;
    reset();
    if (wasShowing) closePreview();
    input.focus();
  });
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    input.value = "";
    if (!file || !details.open) return;
    invalidateDefault();
    cancel();
    const mine = revision;
    close.hidden = false;
    status.textContent = "正在本地解码实验模型…";
    try {
      if (!file.name.toLowerCase().endsWith(".glb") || file.size > MESHOPT_INPUT)
        throw new Error("请选择符合实验上限的 .glb 文件。");
      const bytes = await read(file);
      if (mine !== revision) return;
      const decoded = await client.run(bytes);
      if (mine !== revision || !decoded) return;
      display(file.name, decoded);
      showing = true;
      status.textContent = "实验模型已就绪。不会入库、保存或放映。";
    } catch (failure) {
      if (mine !== revision) return;
      status.textContent = failure instanceof Error ? failure.message : "无法读取实验模型。";
      close.hidden = !showing;
    }
  });
  return { cancel, reset };
}
