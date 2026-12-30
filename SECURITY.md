# Security

## Report a vulnerability

[Send a private report on GitHub](https://github.com/ownmcp/ownmcp/security/advisories/new). Please open no public issue for it.

## What OwnMCP protects

OwnMCP protects your data from other users of the device. It does not protect your data from a program that runs under your own user account.

### Other users of the device

Only your user account can open the data folder of OwnMCP, the Chrome profiles of your accounts and the connection to the engine. An administrator of the device can still get access to them.

### Programs under your own user account

Such a program can do what you can do. It can:

- use your accounts with the `ownmcp` command
- use the rights of any assistant you have connected. These rights set what an assistant can use. They are no lock between two programs.
- read what a website has stored in the Chrome profile of an account
- change the integrations that OwnMCP has loaded. OwnMCP checks their signature when it downloads them, and not again when it starts.
- take the place of the engine. Your assistants and the app then talk to that program.
- run its own script as the signed engine. `ownmcp-engine` is a standalone executable of Bun 1.4.5. With the environment variable `BUN_BE_BUN` set to `1`, it acts as the Bun command line instead of the engine: `BUN_BE_BUN=1 ownmcp-engine run script.ts` runs that script with every API of Bun. No build option of Bun 1.4.5 switches this off.

## The list of integrations

While OwnMCP runs, it checks `registry.ownmcp.dev` for a new signed list of integrations: at each start, then every 6 hours, and 15 minutes after a failed try. It also checks when you start a check yourself, and when you or an assistant adds an account of an integration that is not loaded yet. OwnMCP downloads the list only when it does not have the newest one. A check sends nothing about you or your accounts. GitHub hosts this address, so GitHub sees the IP address of your device.

## What is encrypted

OwnMCP encrypts:

- the messages and profiles it has stored
- its record of what it sent
- your limits and active times
- the names of your accounts

The keys are in your keychain on macOS, in the Credential Manager on Windows and in your keyring on Linux. A program under your user account can read them there, and no window asks you first. On macOS and Linux it can do so while the keychain or keyring is unlocked, which is normally the whole time you are logged in.

OwnMCP does not encrypt the list of the sites and assistants you have connected, the rights of these assistants, the times of their last use, the latest changes you or an assistant made in OwnMCP, and its log.

What a website stores in Chrome by itself is only as protected as in your normal browser.
