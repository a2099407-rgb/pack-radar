import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { ScanResult } from "./scan-types";

export const scanStores = createServerFn({ method: "POST" })
  .validator(z.object({ force: z.boolean().optional() }))
  .handler(async ({ data }): Promise<ScanResult> => {
    const { runScan } = await import("./scan-engine.server");
    return runScan({ force: data.force ?? false });
  });
