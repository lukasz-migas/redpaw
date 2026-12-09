/** What a browser that is neither on the server's machine nor paired sees instead of the board. */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { APP_NAME } from "../../shared/types.ts";
import { post } from "../api.ts";
import { ErrorText } from "./form.tsx";

export function PairPage({
  code,
}: {
  /** The one-time code from the pairing link, or null when the page was opened without one. */
  code: string | null;
}) {
  const client = useQueryClient();
  const pair = useMutation({
    mutationFn: (value: string) => post("/api/pair", { code: value }),
    onSuccess: () => {
      // the code is used up; keep it out of the address, and keep the state, which numbers the page
      window.history.replaceState(window.history.state, "", "#/");
      void client.invalidateQueries({ queryKey: ["session"] });
    },
  });
  const sent = useRef(false);
  const { mutate } = pair;

  useEffect(() => {
    if (!code || sent.current) return;
    sent.current = true; // a code works once, so it must not be sent twice
    mutate(code);
  }, [code, mutate]);

  return (
    <main className="mx-auto max-w-sm space-y-3 p-8 text-center">
      <h1 className="font-semibold tracking-tight">{APP_NAME}</h1>
      {code && !pair.isError ? (
        <p className="text-sm text-muted-foreground">Pairing this device</p>
      ) : (
        <>
          <p className="text-sm">This device is not paired.</p>
          <p className="text-sm text-muted-foreground">
            On the computer that runs {APP_NAME}, open Remote access, choose Pair a device, and scan the code with this
            device.
          </p>
        </>
      )}
      <ErrorText error={pair.error} />
    </main>
  );
}
