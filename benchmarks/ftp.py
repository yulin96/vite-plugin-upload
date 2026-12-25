"""Compare two built FTP entry points against a local pyftpdlib 2.2.0 server."""

import argparse
import logging
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Event, Thread

from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.handlers import FTPHandler
from pyftpdlib.servers import FTPServer

RUNNER = """
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const [outDir, port, ...paths] = process.argv.slice(1)
const variants = await Promise.all(paths.map(async (path) => {
  const { deployFtp } = await import(pathToFileURL(path).href)
  return { deployFtp, times: [] }
}))
console.log = () => {}
for (let round = 0; round < 6; round++) {
  const order = round % 2 ? [...variants].reverse() : variants
  for (const { deployFtp, times } of order) {
    const start = performance.now()
    const result = await deployFtp({
      outDir, host: '127.0.0.1', port: Number(port), user: 'bench', password: 'bench',
      uploadPath: '/site', autoUpload: true, singleBack: false, incremental: false, fancy: false,
    })
    const elapsed = performance.now() - start
    assert.equal(result.success, true)
    assert.equal(result.totalFiles, 1)
    if (round) times.push(elapsed)
  }
}
process.stdout.write(JSON.stringify(variants.map(({ times }) => {
  return times.sort((a, b) => a - b).map(ms => Number(ms.toFixed(2)))
})))
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path, help="baseline dist/ftp/deploy.js")
    parser.add_argument("after", type=Path, help="updated dist/ftp/deploy.js")
    parser.add_argument("--entries", nargs="+", type=int, default=[0, 1000, 50000])
    args = parser.parse_args()
    logging.disable(logging.CRITICAL)
    with TemporaryDirectory(prefix="vite-upload-bench-") as work:
        work = Path(work)
        out_dir = work / "out"
        out_dir.mkdir()
        payload = "body{color:green}\n"
        (out_dir / "payload.css").write_text(payload, encoding="utf-8")
        home = work / "remote"
        site = home / "site"
        site.mkdir(parents=True)
        authorizer = DummyAuthorizer()
        authorizer.add_user("bench", "bench", str(home), perm="elwfd")
        handler = type("BenchHandler", (FTPHandler,), {"authorizer": authorizer})
        server = FTPServer(("127.0.0.1", 0), handler)
        stop = Event()

        def serve():
            while not stop.is_set():
                server.serve_forever(timeout=0.1, blocking=False, handle_exit=False)

        thread = Thread(target=serve, daemon=True)
        thread.start()
        try:
            count = 0
            for limit in sorted(args.entries):
                for index in range(count, limit):
                    (site / f"existing-{index:08}.js").touch()
                count = limit
                (site / "payload.css").unlink(missing_ok=True)
                result = subprocess.check_output(
                    ["node", "--input-type=module", "-e", RUNNER, str(out_dir), str(server.socket.getsockname()[1]),
                     str(args.before.resolve()), str(args.after.resolve())],
                    text=True, timeout=120,
                )
                assert (site / "payload.css").read_text(encoding="utf-8") == payload
                print(f"{count} existing files, baseline then updated times (ms): {result}", flush=True)
        finally:
            stop.set()
            thread.join()
            server.close_all()


if __name__ == "__main__":
    main()
