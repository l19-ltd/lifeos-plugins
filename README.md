# lifeos-plugins

The public index of plugins for [lifeOS](https://github.com/l19-ltd/LifeOS). lifeOS reads `index.json` from this repository when the user turns on **Check the plugin index** in Settings. It is off until they do.

This repository holds no plugin code and no secrets. It lists plugins. Each plugin lives in its own repository and ships a `lifeos-plugin.zip` release asset.

## How listing works

Every listing and every update is a pull request that changes `index.json`. A maintainer reviews it and merges it. Nothing is listed unless a merged pull request put it there.

Each entry pins one release asset by SHA-256. lifeOS downloads the asset only when the user taps Review permissions, checks it against the pin, and refuses it if the hash differs. The install screen is computed from the manifest inside the package, never from text in this index.

## index.json

```json
{
  "schema": 1,
  "plugins": [
    {
      "id": "example-plugin",
      "repo": "owner/example-plugin",
      "version": "1.0.0",
      "tag": "v1.0.0",
      "sha256": "<64 lowercase hex characters, SHA-256 of lifeos-plugin.zip>",
      "category": "plugin",
      "name": "Example plugin",
      "description": "One line for the Browse row.",
      "minAppVersion": "0.15.0",
      "permissions": "A short summary for the Browse row only.",
      "adapter": {
        "command": ["python3", "adapter/sync.py"],
        "files": { "adapter/sync.py": "<sha256 of that file>" }
      }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | The plugin id. Equal to `id` in the package manifest. |
| `repo` | `owner/repo` that holds the release. |
| `version`, `tag` | The version and the release tag it ships under. |
| `sha256` | SHA-256 of the `lifeos-plugin.zip` release asset. This is the pin. |
| `category` | `plugin` or `skill`. |
| `name`, `description` | One line each, for the Browse row. |
| `minAppVersion` | The lowest lifeOS version that runs it. |
| `permissions` | A summary for the Browse row only. lifeOS ignores it on the install screen. |
| `adapter` | Only when the plugin runs a program: the exact command line and the SHA-256 of every file under `adapter/` in the package. |

A version lower than or equal to the one installed is never offered as an update. The full design is in `docs/architecture/plugin-marketplace.md` in the lifeOS repository.

## Adding a plugin

1. Publish a release in your repository with `lifeos-plugin.zip` attached. Run `lifeos plugin validate` on it first.
2. Compute the asset's SHA-256 (`shasum -a 256 lifeos-plugin.zip`).
3. Open a pull request adding your entry to `index.json`.

## CI

`index.schema.json` describes `index.json`. The `validate` workflow (`.github/workflows/validate.yml`) runs `scripts/check-index.mjs` on every pull request that changes the index. For each changed entry it downloads `lifeos-plugin.zip` from the entry's repo and tag, checks the SHA-256 against `sha256`, runs `lifeos plugin validate` on the unpacked package, and for an adapter checks that the entry pins the exact command line and the SHA-256 of every file under `adapter/`. A bad asset hash, an adapter with no pinned command, or an adapter file that differs from its pin fails the check. The workflow needs a `LIFEOS_READ_TOKEN` repository secret (read access to the lifeOS repository, which holds the validator). Run the checker's own tests with `node --test "test/*.test.mjs"`.

Pull requests are merged only after review. A plugin that runs a program is read line by line before it is listed.
