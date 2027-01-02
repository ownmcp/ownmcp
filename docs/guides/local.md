# Set up OwnMCP on this device

Before you start, install OwnMCP, Google Chrome and one of the assistants listed below on this computer.

## 1. Open a terminal and check OwnMCP

On Linux, any terminal works as it is. On macOS, open Terminal and run this line first:

    alias ownmcp="/Applications/OwnMCP.app/Contents/MacOS/ownmcp"

On Windows, open PowerShell and run this line first:

    Set-Alias ownmcp "$env:LOCALAPPDATA\OwnMCP\ownmcp.exe"

That line works only in that window. A new window needs it again. If OwnMCP is installed in another folder, put that folder into the line.

Check that OwnMCP answers. This command opens OwnMCP if it is closed and shows its version:

    ownmcp status show

## 2. Add an account

This command adds your LinkedIn account:

    ownmcp account connect --integration linkedin

After some seconds, Chrome opens a window of its own for the sign-in, separate from your normal Chrome. Sign in there. The window closes by itself once you are signed in. If it stays open, close it.

List your accounts. A few seconds after the window has closed, the new account has the state active:

    ownmcp account list

If the account is not in the list, ask OwnMCP for the reason. The first command printed a line with the word attempt and a long id. Put that id in place of ATTEMPT:

    ownmcp account connect --form follow --attempt ATTEMPT

If the state is checking, wait a few seconds and run this command again. If it is cancelled, the window closed before you were signed in. Start again with the first command.

OwnMCP keeps this answer for 10 minutes after the sign-in has ended.

A script can read the state from the exit code of ownmcp account connect:

- 0: the account is connected
- 1: the command failed, and its output has the reason
- 3: the time for the sign-in is over
- 4: the site refused the sign-in
- 5: the sign-in was cancelled
- 6: a person has to finish the sign-in in the Chrome window
- 7: OwnMCP is still working, so follow the attempt again

A script can also choose the id of the sign-in itself, with --attempt and a new UUID of version 7. If it loses the answer, it runs the same command again. OwnMCP then returns the same sign-in, also after a restart, and opens no second one. The first start has to come within 10 minutes after the id was made.

An assistant gets the same answer as before for 10 minutes after a cancelled, refused or failed sign-in, also when it starts again with a new id, and no window opens. After a connected one, a new id opens its own sign-in, if the site allows another account.

The code names the state of the sign-in. So --form cancel ends with 5 when it worked, and --form present with 6.

Some sites ask for a password or a PIN in a step of the sign-in. A script can take that secret from a password manager and hand it over with --secret-stdin. Put the ids of the attempt and of the step from the last answer in place of ATTEMPT and STEP:

    op read "op://Private/Example School/password" | ownmcp account connect --form follow --attempt ATTEMPT --step STEP --secret-stdin

A step that asks for two values, such as an address and a password, needs a terminal or the OwnMCP app.

Some sites offer more than one way to sign in, such as a phone number in place of a code to scan. The step in the answer then has ways, each with an id and a label. Pick one by its id:

    ownmcp account connect --form follow --attempt ATTEMPT --step STEP --way ID

## 3. Connect an assistant

See which assistants OwnMCP finds on this computer:

    ownmcp client detect

The answer says found, not found or unknown for each name. Unknown means that OwnMCP cannot tell on this system. Connecting can still work.

You can connect these assistants:

- claude-code: Claude Code
- codex-cli: Codex in the terminal
- codex-desktop: Codex in the ChatGPT desktop app
- antigravity-cli: Antigravity in the terminal
- antigravity-desktop: the Antigravity desktop app

Put the name of your assistant in place of claude-code and run this command:

    ownmcp client connect --client claude-code

The answer is one of three: the assistant is connected, there is a command to run, or there is text to add to a file. Do what the answer says. It also says how to restart the assistant. The assistant sees OwnMCP only after that restart.

A newly connected assistant can read and write in all your accounts. It can also change the settings of OwnMCP and remove an account. You can change all of this in OwnMCP under Assistants.

## 4. Check the first read

Ask the assistant to show your LinkedIn profile through OwnMCP. Setup is finished when the answer has the data of your own account. Only that data proves that the assistant reaches your account.

If the assistant has no tools from OwnMCP, open OwnMCP. Then quit the assistant and start it again.

## Help and removal

If something does not work, read repair.txt. It has the first repair for OwnMCP on this system. In the installed copy it is one folder above this guide. If an account is signed out, read signed-out.txt next to this guide. To disconnect an assistant, read leave-client.txt next to this guide.
