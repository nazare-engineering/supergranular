# supergranular.storage

Versioned key-value storage in a SQLite file, for programs written in [Blood](https://blood-lang.org). It
needs nothing else, because SQLite is included as Blood's own `bsqlite` package. For TypeScript, use
[`@supergranular/storage`](../../packages/storage/README.md). Both have the same engine and file format.

> **Alpha.** The API and the file format can change in any release, without a migration. Don't keep your
> only copy of important data in it.

> **Warning:** don't open a file while another program has it open through the original SQLite, such as
> `@supergranular/storage` in Node, or `sqlite3`. A bug in `bsqlite` 0.0.22 can then lose a saved commit. See
> [anomalyco/blood#4048](https://github.com/anomalyco/blood/issues/4048). Using the file one after the other
> is fine.

## Install

It's tested with Blood 0.0.22 on Linux x86-64.

```sh
blood pkg add github:nazare-engineering/supergranular@v0.1.0-alpha.3 --name supergranular.storage --path blood/storage
```

Blood gives packages no access to files or the clock until you allow it. Your `package.blood` needs these
lines (in a workspace, `grants` go in `workspace.blood`). Then run `blood pkg lock`.

```blood
deps: [
    Dep {
        name: "supergranular.storage"
        source: .Git {
            url: "https://github.com/nazare-engineering/supergranular.git"
            tag: "v0.1.0-alpha.3"
            path: "blood/storage"
        }
        caps: [.Clock, .Fs, .Stdio]
    }
]
grants: [Grant { via: ["supergranular.storage", "bsqlite"], caps: [.Clock, .Fs, .Stdio] }]
```

## Example

```blood
namespace app

fn greet(path: str) -> Option<Vec<u8>> needs { std.sys.Clock, std.sys.Fs } fails { supergranular.storage.Error } {
    let store = supergranular.storage.Storage.open(path)?
    defer supergranular.storage.Storage.close(move store)

    let head = store.head()?
    let id = store.commit(head, [supergranular.storage.Mutation.put("greeting", "hello")], .None)?

    let snapshot = store.snapshot(id)?
    defer supergranular.storage.Snapshot.close(move snapshot)
    snapshot.get("greeting")?
}

pub fn main() -> u8 {
    provide { std.sys.SystemFs, std.sys.Clock.Live, std.sys.SystemStdio } {
        match (try greet("knowledge.sqlite")) {
            .Ok(.Some(value)) => {
                std.sys.Stdio.eprintln(value.to_str() ?? "not text")
                0
            },
            .Ok(.None) => 1,
            .Err(e) => {
                std.sys.Stdio.eprintln("storage: $e")
                1
            },
        }
    }
}
```

## Interface

| Function | What it does |
|---|---|
| `Storage.open(path)`, `Storage.open_memory()` | Opens a file, or an empty store that is never saved |
| `store.head()` | Returns the newest revision's id |
| `store.commit(expected, mutations, metadata)` | Makes a new revision. Fails with `Conflict` if the newest one isn't `expected` |
| `store.snapshot(id)` | Opens one revision for reading |
| `snapshot.get(key)`, `snapshot.scan(lower, upper, reverse, limit)` | Reads one value, or a range of entries in key order |
| `store.revision(id)`, `store.history(from, limit)` | Describes one revision, or a list of them, newest first |
| `store.diff(from, to, lower, upper)` | Lists what changed between two revisions |
| `store.collect_garbage(keep_latest, retain)` | Deletes old revisions and the data only they use |

Ranges are `lower <= key < upper`, and an empty `upper` means no limit. For all entries, pass `supergranular.storage.NO_LIMIT` as `limit`. `scan` and `diff` hold their whole
result in memory.

Blood makes you close every store and snapshot. A snapshot still works after its store closes. Garbage
collection keeps what open snapshots read, but only those opened from the same `Storage`.

To store data in a different SQLite, provide your own `Sql` service and call the functions in
`engine.blood` inside your own transactions. The Wasm build does this.

## License

Apache-2.0
