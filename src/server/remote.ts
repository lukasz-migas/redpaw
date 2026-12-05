/**
 * Remote access (ADR 0012): which ways in are switched on, and the devices that were paired.
 * A device holds a random token; only its hash is kept, so the file cannot be used to get in.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Device, Pairing } from "../shared/types.ts";
import { homeDir } from "./config.ts";

/** Name of the cookie that carries a device token. */
export const DEVICE_COOKIE = "redpaw_device";

const PAIRING_MS = 10 * 60_000;
/** How stale "last seen" may get before it is written to disk again. */
const SEEN_MS = 10 * 60_000;

interface StoredDevice extends Device {
  /** SHA-256 of the token, in hex. */
  hash: string;
}

interface Stored {
  lan: boolean;
  tailscale: boolean;
  devices: StoredDevice[];
}

function hash(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/** A short name for a browser, from its User-Agent header. */
export function deviceName(userAgent: string): string {
  const systems: [RegExp, string][] = [
    [/iPhone/, "iPhone"],
    [/iPad/, "iPad"],
    [/Android/, "Android"],
    [/Macintosh|Mac OS X/, "Mac"],
    [/Windows/, "Windows"],
    [/Linux/, "Linux"],
  ];
  // the order matters: Chrome also says Safari, and Edge also says Chrome
  const browsers: [RegExp, string][] = [
    [/Edg/, "Edge"],
    [/Firefox|FxiOS/, "Firefox"],
    [/Chrome|CriOS/, "Chrome"],
    [/Safari/, "Safari"],
  ];
  const system = systems.find(([pattern]) => pattern.test(userAgent))?.[1] ?? "Unknown device";
  const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1];
  return browser ? `${system}, ${browser}` : system;
}

/** Addresses of this machine on its networks, for the given port. */
export function lanUrls(port: number): string[] {
  return Object.values(os.networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter((address) => address.family === "IPv4" && !address.internal && !address.address.startsWith("169.254."))
    .map((address) => `http://${address.address}:${port}`);
}

export class Remote {
  /** Why the port for remote devices could not be opened; set by whoever listens on it. */
  doorError: string | null = null;

  /** The port remote devices connect to. */
  readonly port: number;

  private readonly file: string | null;
  private stored: Stored = { lan: false, tailscale: false, devices: [] };
  private pairing: { hash: Buffer; expiresAt: number } | null = null;
  private readonly listeners = new Set<() => void>();

  /** Settings and devices are kept in `file`; pass null to keep them in memory only. */
  constructor(port: number, file: string | null = path.join(homeDir(), "remote.json")) {
    this.port = port;
    this.file = file;
    if (!file) return;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Stored>;
      this.stored = {
        lan: raw.lan === true,
        tailscale: raw.tailscale === true,
        devices: Array.isArray(raw.devices) ? raw.devices.filter((device) => typeof device?.hash === "string") : [],
      };
    } catch {
      // no file yet, or not readable: start with everything off and nothing paired
    }
  }

  private save(): void {
    if (this.file) writeFileSync(this.file, `${JSON.stringify(this.stored, null, 2)}\n`, { mode: 0o600 });
  }

  /** Call `listener` when a way in is switched or a device is revoked. Returns how to stop. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    this.save();
    for (const listener of this.listeners) listener();
  }

  /** Devices on the same network may connect. */
  get lan(): boolean {
    return this.stored.lan;
  }

  /** Tailscale Serve was set up to forward to the port for remote devices. */
  get tailscale(): boolean {
    return this.stored.tailscale;
  }

  /** Switch a way in on or off. */
  setAccess(access: { lan?: boolean; tailscale?: boolean }): void {
    this.stored = { ...this.stored, ...access };
    this.changed();
  }

  get devices(): Device[] {
    return this.stored.devices.map(({ hash: _hash, ...device }) => device);
  }

  /** True while the device has not been revoked. */
  has(id: string): boolean {
    return this.stored.devices.some((device) => device.id === id);
  }

  /** Make a new one-time pairing code. Any earlier code stops working. */
  startPairing(now = Date.now()): Pairing {
    const code = randomBytes(16).toString("base64url");
    this.pairing = { hash: hash(code), expiresAt: now + PAIRING_MS };
    return { code, expiresAt: new Date(this.pairing.expiresAt).toISOString() };
  }

  /** Trade a pairing code for a device token. Null when the code is wrong, used or too old. */
  pair(code: string, name: string, now = Date.now()): string | null {
    const pairing = this.pairing;
    if (!pairing || now > pairing.expiresAt || !timingSafeEqual(pairing.hash, hash(code))) return null;
    this.pairing = null;
    const token = randomBytes(32).toString("base64url");
    this.stored.devices.push({
      id: randomBytes(8).toString("hex"),
      name: name.slice(0, 60),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: null,
      hash: hash(token).toString("hex"),
    });
    this.save();
    return token;
  }

  /** The device a token belongs to, or null. Also notes that the device was seen. */
  verify(token: string | undefined, now = Date.now()): Device | null {
    if (!token) return null;
    const given = hash(token);
    const device = this.stored.devices.find((candidate) => {
      const known = Buffer.from(candidate.hash, "hex");
      return known.length === given.length && timingSafeEqual(known, given);
    });
    if (!device) return null;
    if (!device.lastSeenAt || now - Date.parse(device.lastSeenAt) > SEEN_MS) {
      device.lastSeenAt = new Date(now).toISOString();
      this.save();
    }
    const { hash: _hash, ...known } = device;
    return known;
  }

  /** Forget a device; its token stops working at once. */
  revoke(id: string): void {
    this.stored.devices = this.stored.devices.filter((device) => device.id !== id);
    this.changed();
  }
}
