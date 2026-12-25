// Cross-language round trip of the telemetry messages (TypeScript <-> Python, #228).
//
// Every case has three committed files in schemas/fixtures/telemetry: `<Message>.json` (the
// message in Protobuf JSON, written by hand), `<Message>.py.bin` (its Python encoding, written
// by `python -m forge_dash.proto_fixtures`) and `<Message>.es.bin` (its encoding here, written
// by `npm run gen:proto-fixtures`). tests/test_proto_roundtrip.py is the Python side.

import { readFileSync, writeFileSync } from "node:fs";
import { env } from "node:process";
import { fileURLToPath } from "node:url";

import { fromBinary, fromJsonString, toBinary, toJson } from "@bufbuild/protobuf";
import type { DescMessage } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";

import {
  ColumnarHistoryResponseSchema,
  DiagMetricId,
  DirtyMode,
  IngestEnvelopeSchema,
  PowerProfile,
  SamplePointSchema,
  ScheduleState,
  StreamFrameSchema,
} from "./generated/telemetry_pb";

const updateFixtures = env["UPDATE_PROTO_FIXTURES"] === "1";

const cases: readonly (readonly [string, DescMessage])[] = [
  ["ColumnarHistoryResponse", ColumnarHistoryResponseSchema],
  ["IngestEnvelope", IngestEnvelopeSchema],
  ["SamplePoint", SamplePointSchema],
  ["StreamFrame", StreamFrameSchema],
];

function fixturePath(file: string): string {
  return fileURLToPath(new URL(`../../schemas/fixtures/telemetry/${file}`, import.meta.url));
}

function readBinary(file: string): Uint8Array {
  return new Uint8Array(readFileSync(fixturePath(file)));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readJson(name: string): string {
  return readFileSync(fixturePath(`${name}.json`), "utf8");
}

describe("telemetry protobuf round trip", () => {
  it.each(cases)("%s: the TypeScript encoding matches the committed fixture", (name, schema) => {
    const encoded = toBinary(schema, fromJsonString(schema, readJson(name)));
    if (updateFixtures) writeFileSync(fixturePath(`${name}.es.bin`), encoded);
    expect(encoded.length).toBeGreaterThan(0);
    expect(hex(encoded)).toBe(hex(readBinary(`${name}.es.bin`)));
  });

  it.each(cases)("%s: decodes the Python encoding", (name, schema) => {
    // Compared as Protobuf JSON (NaN is the string "NaN"): Python writes map entries in key
    // order, this runtime in insertion order, so the two encodings need not be the same bytes.
    const decoded = fromBinary(schema, readBinary(`${name}.py.bin`));
    expect(toJson(schema, decoded)).toEqual(toJson(schema, fromJsonString(schema, readJson(name))));
  });

  it("decodes the Python columnar history into typed columns", () => {
    const history = fromBinary(
      ColumnarHistoryResponseSchema,
      readBinary("ColumnarHistoryResponse.py.bin"),
    );
    const host = history.hosts[0];
    expect(host).toBeDefined();
    if (host === undefined) return;
    expect(history.strings[host.host]).toBe("dell-a");
    expect(host.tsDeltaMs).toEqual([0n, 5000n, 5001n, -2n]);
    expect(host.memUsedBytes).toEqual([1099511627776n, 2n, 3n, 4n]);
    expect(host.swapUsedBytes[3]).toBe(18446744073709551615n);
    expect(host.diagColumns[DiagMetricId.CPU_IOWAIT_PCT]?.values).toEqual([0.5, NaN, 1.5, 2.5]);
    expect(host.devices[0]?.isVirtual).toBe(false);
    const resource = host.net[0]?.resources[0]?.resource;
    expect(resource === undefined ? undefined : history.strings[resource]).toBe("ghcr.io");
  });

  it("keeps optional presence of the Python sample", () => {
    const sample = fromBinary(SamplePointSchema, readBinary("SamplePoint.py.bin"));
    const cpu = sample.diagnostics?.cpu;
    expect(cpu?.cpuStealPct).toBe(0);
    expect(cpu?.cpuIdlePct).toBeUndefined();
    expect(sample.diagnostics?.netResources?.resources).toEqual([]);
    expect(sample.ghJobsRunning).toBeUndefined();
    expect(sample.diagnostics?.vm?.dirtyMode).toBe(DirtyMode.BYTES);
  });

  it("decodes the Python stream frame and ingest envelope", () => {
    const frame = fromBinary(StreamFrameSchema, readBinary("StreamFrame.py.bin"));
    expect(frame.seq).toBe(9007199254740993n);
    expect(frame.payload.case).toBe("coldState");
    if (frame.payload.case !== "coldState") return;
    expect(frame.payload.value.scheduleState).toBe(ScheduleState.DRAINING);
    expect(new TextDecoder().decode(frame.payload.value.jsonBlocks["fleet"])).toBe(
      '{"draining":true}',
    );

    const envelope = fromBinary(IngestEnvelopeSchema, readBinary("IngestEnvelope.py.bin"));
    expect(envelope.hardwareHash).toBe(18446744073709551615n);
    expect(envelope.hardwareJson).toBeUndefined();
    expect(envelope.attestation?.json).toBeUndefined();
    expect(envelope.ghLanes?.lanes?.lanes[0]?.maxSlots).toBe(8);
    expect(envelope.powerStatus?.status?.profile).toBe(PowerProfile.ECO);
  });
});
