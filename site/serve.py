"""Serve the built project website on the first available loopback port."""

import argparse
import errno
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def main() -> None:
    """Start at the requested port and retry only if it is in use."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", type=int)
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("port must be between 0 and 65535")

    directory = Path(__file__).resolve().parents[1] / "build" / "site"
    handler = partial(SimpleHTTPRequestHandler, directory=directory)
    for port in range(args.port, 65536):
        try:
            server = ThreadingHTTPServer(("127.0.0.1", port), handler)
        except OSError as error:
            if error.errno != errno.EADDRINUSE:
                raise
            continue

        with server:
            print(f"Serving docs at http://127.0.0.1:{server.server_port}/", flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass
        return

    parser.exit(1, f"No available loopback port at or above {args.port}.\n")


if __name__ == "__main__":
    main()
