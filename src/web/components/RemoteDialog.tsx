/**
 * Remote access (ADR 0012): the ways a phone can reach this computer, pairing by QR code, and the
 * paired devices. Shown only on the computer that runs the server.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { APP_NAME, type Pairing, type RemoteStatus } from "../../shared/types.ts";
import { ago, post, useRemote } from "../api.ts";
import { ErrorText, Field, SELECT } from "./form.tsx";

/** Text from the Tailscale CLI, with the addresses in it made into links. */
function Linked({ text }: { text: string }) {
  return (
    <>
      {text.split(/(https:\/\/\S+)/).map((part, index) =>
        part.startsWith("https://") ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text never reorder, so the index is a fine key
          <a key={index} href={part} target="_blank" rel="noreferrer" className="underline">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

const HELP = "text-xs text-muted-foreground";
const WARNING = "text-xs text-warn";

export function RemoteDialog({ open, now, onClose }: { open: boolean; now: number; onClose: () => void }) {
  const client = useQueryClient();
  const { data: status, error } = useRemote(open);
  const change = useMutation({
    mutationFn: ({ url, body }: { url: string; body: unknown }) => post(url, body),
    onSettled: () => client.invalidateQueries({ queryKey: ["remote"] }),
  });
  /** The code on show, and how many devices were paired when it was made. */
  const [pairing, setPairing] = useState<(Pairing & { devices: number }) | null>(null);
  const [address, setAddress] = useState("");
  const startPairing = useMutation({
    mutationFn: () => post<Pairing>("/api/remote/pairing", {}),
    onSuccess: (made) => setPairing({ ...made, devices: status?.devices.length ?? 0 }),
  });

  const tailscale = status?.tailscale;
  const addresses = status ? reachable(status) : [];
  const chosen = addresses.includes(address) ? address : (addresses[0] ?? null);
  // a code is good for one device and for ten minutes; after either, stop showing it
  const live =
    pairing && status && status.devices.length === pairing.devices && now < Date.parse(pairing.expiresAt)
      ? pairing
      : null;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Remote access</DialogTitle>
          <DialogDescription>
            Use {APP_NAME} from your phone. Everything here is off until you turn it on, and every device has to be
            paired once.
          </DialogDescription>
        </DialogHeader>
        <ErrorText error={error} />
        {status && tailscale && (
          <div className="space-y-5">
            <Part title="Tailscale">
              <p className={HELP}>
                From anywhere, over HTTPS, for devices signed in to your Tailscale account. Tailscale has to be
                installed on this computer and on the phone.
              </p>
              {!tailscale.installed ? (
                <p className={WARNING}>
                  Tailscale was not found on this computer. <Linked text="Get it at https://tailscale.com/download" />
                </p>
              ) : !tailscale.running ? (
                <p className={WARNING}>Tailscale is installed but not connected. Open it and sign in.</p>
              ) : tailscale.busy ? (
                <p className={WARNING}>
                  Tailscale Serve already uses port 443 on this computer for something else, so it is left alone.
                </p>
              ) : (
                <div className="flex items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {tailscale.serving ? tailscale.url : "Not set up"}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={change.isPending}
                    onClick={() => change.mutate({ url: "/api/remote/tailscale", body: { on: !tailscale.serving } })}
                  >
                    {tailscale.serving ? "Turn off" : "Set up Tailscale Serve"}
                  </Button>
                </div>
              )}
            </Part>

            <Part title="Local network">
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={status.lan}
                  disabled={change.isPending}
                  onChange={(event) => change.mutate({ url: "/api/remote/lan", body: { on: event.target.checked } })}
                />
                <span>
                  Let devices on the same network connect
                  <span className={`block ${HELP}`}>
                    Plain HTTP, so a device connected this way can read but not change anything. Use it on networks you
                    trust: anyone on the network can reach the pairing screen; only paired devices get further.
                  </span>
                </span>
              </label>
              {status.lan && status.lanUrls.length === 0 && (
                <p className={WARNING}>This computer has no address on a local network right now.</p>
              )}
            </Part>

            {change.error && (
              <p role="alert" className="whitespace-pre-wrap break-words text-xs text-bad">
                <Linked text={change.error.message} />
              </p>
            )}
            {status.doorError && (
              <p className={WARNING}>The port for remote devices could not be opened: {status.doorError}</p>
            )}

            <Part title="Pair a device">
              {!chosen ? (
                <p className={HELP}>Turn on Tailscale or the local network first.</p>
              ) : live ? (
                <div className="space-y-2">
                  {addresses.length > 1 && (
                    <Field label="Address the device will use">
                      <select className={SELECT} value={chosen} onChange={(event) => setAddress(event.target.value)}>
                        {addresses.map((item) => (
                          <option key={item} value={item}>
                            {item}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                  <div className="mx-auto w-fit rounded-lg bg-white p-3">
                    <QRCodeSVG value={`${chosen}/#/pair/${live.code}`} size={208} />
                  </div>
                  <p className={`text-center ${HELP}`}>
                    Scan with the phone's camera. Works once, for the next{" "}
                    {Math.max(1, Math.ceil((Date.parse(live.expiresAt) - now) / 60_000))} minutes.
                  </p>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <p className={`flex-1 ${HELP}`}>Shows a code for one device, valid for ten minutes.</p>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={startPairing.isPending}
                    onClick={() => startPairing.mutate()}
                  >
                    Show pairing code
                  </Button>
                </div>
              )}
              <ErrorText error={startPairing.error} />
            </Part>

            <Part title="Paired devices">
              {status.devices.length === 0 ? (
                <p className={HELP}>None yet.</p>
              ) : (
                <ul className="divide-y rounded-lg border">
                  {status.devices.map((device) => (
                    <li key={device.id} className="flex items-center gap-2 py-1 pl-3 pr-1 text-sm">
                      <span className="min-w-0 flex-1 truncate">{device.name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        paired {ago(device.createdAt, now)} ago,{" "}
                        {device.lastSeenAt ? `seen ${ago(device.lastSeenAt, now)} ago` : "not seen since"}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={change.isPending}
                        onClick={() => change.mutate({ url: "/api/remote/revoke", body: { id: device.id } })}
                      >
                        Revoke
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </Part>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The addresses a phone can open right now, the Tailscale one first. */
export function reachable(status: RemoteStatus): string[] {
  const { serving, url } = status.tailscale;
  return [...(serving && url ? [url] : []), ...(status.lan ? status.lanUrls : [])];
}
