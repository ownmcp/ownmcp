# Use OwnMCP from your other computers

With this guide, Claude Code on another computer of yours uses the accounts in OwnMCP on this device. The connection goes over Tailscale, your private network.

On your private network, this device uses your Tailscale identity to sign in your assistant without contacting OwnMCP's servers.

## What you need

- OwnMCP on this device with at least one account. If you do not have that yet, start with local.txt next to this guide.
- Tailscale on this device and on the other computer. Sign in to both as the same person.
- MagicDNS and HTTPS certificates, turned on in Tailscale. Both switches are on this page: https://login.tailscale.com/admin/dns
- Claude Code on the other computer.

Tailscale's free Personal plan is for non-commercial use only. You find the plans at https://tailscale.com/pricing

With HTTPS certificates on, Tailscale gets a certificate for this device. The full name of the device in your Tailscale network is then in a public list for good. If the name says more than you like, change it in Tailscale first.

## 1. Turn it on

On this device, open OwnMCP and select "Settings", then "Private network". Turn on "Tailscale HTTPS".

The line below the switch says "Starting". The first start can take more than a minute. When it says "Ready", the address of this device is below it. Copy the address.

If the line says something else, it also says what to do. After that, OwnMCP goes on by itself. If it says "Not available on this system yet", this version of OwnMCP does not offer this on your system. Update OwnMCP when a version offers it.

You can also do this in a terminal. Part 1 of local.txt says how to open one. The first command turns it on, the second one shows the state and the address:

    ownmcp tailscale route --on true
    ownmcp tailscale show

## 2. Add OwnMCP on the other computer

Open a terminal on the other computer. Put the address of your device in place of ADDRESS and run these two commands:

    claude mcp add --transport http --scope user ownmcp ADDRESS
    claude mcp login ownmcp

The second command opens a browser for a moment and signs you in. You type no password. If that computer has no browser, put --no-browser at the end of the second command. Claude Code then shows a link. Open it on another computer that is signed in to Tailscale as you, and follow what the terminal says.

This device tells you that a new assistant signed in. The assistant is now in OwnMCP under "Assistants".

A newly signed-in assistant can read and write in all your accounts. To change that, select it under "Assistants".

## 3. Check the first read

Start Claude Code again on the other computer. Ask it to show your LinkedIn profile through OwnMCP. Setup is finished when the answer has the data of your own account.

This device has to be awake, and OwnMCP has to be open on it. The window can be closed.

## Who can reach your accounts

Every program on a computer that is signed in to Tailscale as you can sign in to OwnMCP in the same way. It does not ask you first. This device tells you about each new assistant, and you can remove it.

OwnMCP trusts this device. Another user account on it can read the address that Tailscale forwards to, and use your connected accounts through it. Leave the switch off on a device that you share.

Other people in your Tailscale network cannot sign in. The same holds for a person that you share this device with in Tailscale.

An assistant chooses its own name, and OwnMCP cannot check it.

If you want no assistant on your other computers to reach your accounts any more, turn off "Tailscale HTTPS".

## Before you give this device away

1. Turn off "Tailscale HTTPS" in OwnMCP and wait until the line below it says "Off".
2. Sign out of Tailscale on this device and remove the device here: https://login.tailscale.com/admin/machines
3. Give the next person a user account of their own on the computer. Whoever can sign in to your user account can use your accounts in OwnMCP.

## Help and removal

"Connection details" in "Settings" shows what the last attempt did. If one of your accounts is signed out, read signed-out.txt next to this guide. To remove an assistant, read leave-remote.txt next to this guide.
