# Disconnect an assistant

This guide ends the access of one assistant to OwnMCP on this computer.

You can do this in the app: open OwnMCP, select "Assistants", select the assistant and then "Disconnect". The steps below do the same with a command.

## 1. Open a terminal

On Linux, any terminal works as it is. On macOS, open Terminal and run this line first:

    alias ownmcp="/Applications/OwnMCP.app/Contents/MacOS/ownmcp"

On Windows, open PowerShell and run this line first:

    Set-Alias ownmcp "$env:LOCALAPPDATA\OwnMCP\ownmcp.exe"

That line works only in that window. A new window needs it again. If OwnMCP is installed in another folder, put that folder into the line.

## 2. Disconnect the assistant

Put the name of your assistant in place of claude-code and run this command:

    ownmcp client undo --client claude-code

- claude-code: Claude Code
- codex-cli: Codex in the terminal
- codex-desktop: Codex in the ChatGPT desktop app
- antigravity-cli: Antigravity in the terminal
- antigravity-desktop: the Antigravity desktop app

When the answer says that the assistant is disconnected, its access has ended. If the answer also names a setup made by hand, that setup may still have access. If the entry for OwnMCP is still in the settings of the assistant, the answer says so. Follow the step it gives to remove the entry. OwnMCP removes only its own entry and leaves the rest of that file as it is.

When the answer asks you to check the settings of the assistant, OwnMCP cannot tell which profile the entry names. The assistant may still have access until you remove that entry yourself.

If another assistant uses the same profile in OwnMCP, nothing is changed at first. The answer names that assistant. To disconnect both, run the command again with --others true at the end. OwnMCP then also removes its entry from the settings of that assistant. If an entry stays there, the answer names the assistant, and you remove the entry yourself.

## 3. Restart and check

Restart the assistant. Check that OwnMCP is gone from it.

## What disconnecting does not do

It does not stop a message that is already on its way to a site. OwnMCP writes down if it arrived. Nothing that was still waiting is sent.

Disconnecting is not a lock. Any program that runs under your user account, this assistant included, can still start OwnMCP by itself and use your accounts. If you do not trust a program, remove it from your computer.

## What stays

- your accounts in OwnMCP and their stored data
- your other assistants
- the rights that this assistant had. They come back when you connect it again.
