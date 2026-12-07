/**
 * Niimbot printers over Web Bluetooth (D-045), through niimbluelib (MIT, the library behind
 * NiimBlue). Loaded on demand from printers.ts. Chromium only, and only on https or localhost.
 */
import {
  ImageEncoder,
  LabelType,
  NiimbotBluetoothClient,
  PageColorType,
  type HeartbeatEvent,
} from "@mmote/niimbluelib";
import { rasterCanvas, type Raster } from "./canvas.ts";
import { DEFAULT_DPI, type Printer, type PrintJob, type Progress } from "./printers.ts";

/** The middle `head` dots of a raster: a 50 mm label is wider than the B1's 48 mm head. */
function cropToHead(r: Raster, head: number): Raster {
  if (r.width <= head) return r;
  const off = Math.floor((r.width - head) / 2);
  const ink = new Uint8Array(head * r.height);
  for (let y = 0; y < r.height; y++)
    ink.set(r.ink.subarray(y * r.width + off, y * r.width + off + head), y * head);
  return { ...r, width: head, ink };
}

export async function connectNiimbot(): Promise<Printer> {
  const client = new NiimbotBluetoothClient();
  const conn = await client.connect();
  const meta = client.getModelMetadata();
  const taskType = client.getPrintTaskType();
  if (!meta || !taskType) {
    await client.disconnect();
    throw new Error(`${conn.deviceName ?? "This printer"} isn't a model niimbluelib knows how to print on.`);
  }
  const info = client.getPrinterInfo();
  const head = info.printheadWidth ?? Math.round((48 / 25.4) * meta.dpi);
  const printer: Printer = {
    id: `niimbot:${info.serial ?? meta.model}`,
    headDots: info.printheadWidth,
    dpi: meta.dpi ?? DEFAULT_DPI,
    headMm: (head / meta.dpi) * 25.4,
    name: `Niimbot ${meta.model.replace(/_/g, " ")}`,
    status: info.batteryPercents !== undefined ? `battery ${info.batteryPercents} %` : undefined,
    async print({ rasters, copies, density }: PrintJob, progress?: Progress) {
      const total = rasters.length * copies;
      const task = client.protocol.newPrintTask(taskType, {
        totalPages: total,
        density: Math.min(meta.densityMax, Math.max(meta.densityMin, density)),
        labelType: LabelType.WithGaps,
        pageColor: PageColorType.SingleColor,
      });
      let done = 0;
      progress?.(0, total);
      try {
        await task.printInit();
        for (const r of rasters) {
          const canvas = rasterCanvas(cropToHead(r, head));
          const encoded = ImageEncoder.encodeCanvas(canvas, PageColorType.SingleColor, meta.printDirection);
          await task.printPage(encoded, copies);
          await task.waitForPageFinished();
          done += copies;
          progress?.(done, total);
        }
        await task.waitForFinished();
      } finally {
        await task.printEnd();
      }
    },
    async disconnect() {
      client.stopHeartbeat();
      await client.disconnect();
    },
    onDisconnect(cb) {
      client.on("disconnect", cb);
    },
  };
  client.on("heartbeat", (e: HeartbeatEvent) => {
    if (e.data.batteryPercents !== undefined) printer.status = `battery ${e.data.batteryPercents} %`;
  });
  client.startHeartbeat();
  return printer;
}
