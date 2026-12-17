# Install

Atom-lite needs Node.js >= 22.19.

```bash
npm install -g atom-lite
atom-lite --version
```

## Run without installing

```bash
npx atom-lite "fix the failing test"
```

## Update

In the TUI, `/update` checks npm for a newer release and installs it with the package manager that owns the running install: `npm`, `bun`, `pnpm`, or `yarn`. Under `npx` it prints the `npx atom-lite@latest` command instead. `/update --check` only reports, and you restart Atom-lite after an update.

When a newer release exists, the startup banner shows `vX.Y.Z available · /update` beside the logo. The automatic check runs at most once per day and is skipped for source checkouts.

To update by hand:

```bash
npm install -g atom-lite@latest
```

## Default provider

The first run uses the Kilo AI Gateway at `https://api.kilo.ai/api/gateway` with the free `kilo-auto/free` model. No API key is required; anonymous use is rate-limited to 200 requests per hour per IP.

Override the profile or model for one run:

```bash
atom-lite --provider ollama --model qwen2.5-coder:7b
```

See [Providers](./providers.md) for setup.

## Extensions

Install an extension with one command after installing Atom-lite:

```bash
atom-lite install ./my-extension
atom-lite install npm:@scope/name
atom-lite install owner/repo
atom-lite extension list
```

Installs default to user scope; add `-l` for a project declaration. See
[Extensions](./extensions.md#install) for sources, flags, pins, and trust.

## Verify

```bash
atom-lite --version
atom-lite --help
atom-lite "say hello"
```

If the provider is unreachable or the model is unknown, see [Troubleshooting](./troubleshooting.md).
