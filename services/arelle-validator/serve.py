"""Run the validator on this machine, with the same handler the host serves.

    ARELLE_VALIDATOR_TOKEN=<any text> python serve.py [port]

Then point the application at it:

    BOLAGSVERKET_ARELLE_VALIDATOR_URL=http://127.0.0.1:8787/api/validate
    BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN=<the same text>
"""

import importlib.util
import sys
from http.server import ThreadingHTTPServer
from pathlib import Path


def load_handler():
    entry = Path(__file__).resolve().parent / "api" / "validate.py"
    spec = importlib.util.spec_from_file_location("validator_entry", entry)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.handler


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
    server = ThreadingHTTPServer(("127.0.0.1", port), load_handler())
    print(f"Arelle validator on http://127.0.0.1:{server.server_port}/api/validate", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
