# Remove an assistant on another computer

This guide ends the access of an assistant that uses OwnMCP over your private Tailscale network.

## 1. Remove it on this device

1. Open OwnMCP and select "Assistants".
2. Select the assistant. The ones on your other computers have the words "Private network" beside them. If several have the same name, open each one to see when it signed in and when it was used.
3. Select "Remove", then "Remove" again.

Its sign-in and its access to your accounts end. A step that is still running can take about a minute to end.

You can also do this in a terminal. Part 1 of local.txt says how to open one. The first command lists the assistants. Put the clientId of the assistant in place of ID in the second command:

    ownmcp client list
    ownmcp client remove --registration ID

## 2. Remove OwnMCP on the other computer

For Claude Code, run this command in a terminal on the other computer:

    claude mcp remove ownmcp --scope user

This step is also the way out when Claude Code can no longer sign in after you removed it. Run the command, then add OwnMCP again with part 2 of tailscale.txt next to this guide.

## What removing does not do

Removing is not a lock. While "Tailscale HTTPS" is on, an assistant on a computer that is signed in to Tailscale as you can sign in again. To keep it out, turn off "Tailscale HTTPS" in "Settings", under "Private network".

It does not stop a message that is already on its way to a site. OwnMCP writes down if it arrived.

## What stays

- your accounts in OwnMCP and their stored data
- your other assistants
- what this assistant did, under "Activity"

If the assistant signs in again, OwnMCP treats it as a new one. It can then read and write in all your accounts.
