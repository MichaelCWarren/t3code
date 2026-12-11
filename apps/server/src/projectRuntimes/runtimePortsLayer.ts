import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PortScanner from "../preview/PortScanner.ts";
import { RuntimeService } from "./RuntimeService.ts";

/** Lets the preview scanner ask each running runtime for its published and forwarded ports. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const runtimes = yield* RuntimeService;
    const portDiscovery = yield* PortScanner.PortDiscovery;
    yield* portDiscovery.addRuntimePortSource(runtimes.publishedPorts);
    yield* portDiscovery.addRuntimeListenerSource(runtimes.forwardedPorts);
  }),
);
