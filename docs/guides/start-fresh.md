# Start OwnMCP fresh

Use this guide when OwnMCP says that it cannot open your data and offers "Start fresh", or when it sends you here for an entry that is not a key.

If OwnMCP says that an entry is not a key, go to the part "If an entry is not a key" near the end. Skip the parts before it.

## 1. Look for the file or its key first

OwnMCP cannot open one of these two files in its data folder. The file is missing or damaged, or its key is gone:

- accounts.sqlite, directly in the data folder
- fence.db, in the folder fence inside the data folder

If you moved the file or have a backup, you keep your data. Quit OwnMCP, put the file back in its place, then open OwnMCP again. Part 3 says where the data folder is. If an older copy of a file came back, an assistant that follows an account can keep things that OwnMCP no longer has, and can miss changes that came after. A new snapshot repairs both.

If OwnMCP says that the key is missing, a backup of the file does not help. Restore a backup of your keychain, your keyring or Credential Manager, then open OwnMCP again.

If you have neither, start fresh.

## 2. What you lose

After a fresh start, OwnMCP works like a new installation. These things are gone from it:

- your accounts. You sign in to each one again.
- the saved messages and profiles. OwnMCP reads them from the site again.
- the limits you set and your active times
- your choice for "Update automatically". The integrations update by themselves again. On macOS and Windows, OwnMCP does too.
- the record of what was sent. A message that was already sent can be sent a second time.
- the count of used limits. OwnMCP counts from zero again.
- the connections of your assistants and their rights. A newly connected assistant can read and write in all your accounts, even if you allowed it less before.

These things stay:

- everything on the site, for example on LinkedIn
- OwnMCP itself and the switch "Open at login"
- your old data folder. Nothing is deleted. It still has your old sign-ins and saved messages, so do not share it. Delete it when you are sure that you do not want to go back.

Do not remove anything from your keychain, your keyring or Credential Manager. The old data folder opens only with the keys in there.

## 3. Rename the data folder

### macOS

1. Click the OwnMCP icon in the menu bar and choose Quit. Closing the window does not quit OwnMCP.
2. Open Finder. In the menu Go, choose Go to Folder.
3. Type ~/Library/Application Support and press Return.
4. Click the folder dev.ownmcp.desktop once and press Return. Now you can change its name.
5. Add .old at the end, so that the name is dev.ownmcp.desktop.old, and press Return.
6. Open OwnMCP again.

### Windows

1. Right-click the OwnMCP icon in the corner of the taskbar and choose Quit. Closing the window does not quit OwnMCP.
2. Open Explorer. Click into the address bar, type %LOCALAPPDATA% and press Enter.
3. Click the folder dev.ownmcp.desktop once and press F2. Now you can change its name.
4. Add .old at the end, so that the name is dev.ownmcp.desktop.old, and press Enter.
5. Open OwnMCP again.

If Windows does not let you rename the folder, OwnMCP is still open. Quit it and try again.

Leave the folder OwnMCP beside it where it is. It holds the app.

### Linux

1. Click the OwnMCP icon in the panel and choose Quit. Closing the window does not quit OwnMCP.
2. Open your file manager in your home folder and show hidden files. In Files of GNOME, press Ctrl and H together.
3. Open the folder .local, then the folder share.
4. Click the folder dev.ownmcp.desktop once and press F2. Now you can change its name.
5. Add .old at the end, so that the name is dev.ownmcp.desktop.old, and press Enter.
6. Open OwnMCP again.

If XDG_DATA_HOME is set, the data folder is in there instead.

In place of steps 2 to 5, you can run this line in a terminal:

    mv ~/.local/share/dev.ownmcp.desktop ~/.local/share/dev.ownmcp.desktop.old

## 4. Set up OwnMCP again

1. Under Integrations, choose "Add integration" and sign in. Do this for each account.
2. Set your limits and active times again.
3. Under Assistants, choose "Connect assistant" and connect each assistant again. If you cannot connect one there, use part 3 of local.txt next to this guide.
4. Restart the assistant.
5. Under Assistants, check what each assistant may do. The page is empty until an assistant is connected again.

OwnMCP counts your used limits from zero now. If your assistants already did a lot today, let them wait until tomorrow.

## If you find the file later

You can go back to the old data folder. It does not have what you did in OwnMCP after the fresh start. A message that was sent in between can be sent a second time.

1. Quit OwnMCP.
2. Rename the folder dev.ownmcp.desktop to dev.ownmcp.desktop.new.
3. Rename the folder dev.ownmcp.desktop.old to dev.ownmcp.desktop.
4. Put the file back in its place in that folder.
5. Open OwnMCP again. Your accounts, limits, active times and saved messages are back.
6. Connect each assistant again that you connected after the fresh start.

## If an entry is not a key

Follow this part only when OwnMCP says that your keychain, your keyring or Credential Manager has an entry that is not a key.

Remove no other entry. All entries of OwnMCP look alike, and each of your accounts has one. Without its entry, the data behind it cannot be opened again.

The data behind the damaged entry stays closed after you remove it. If you have a backup of your keychain, your keyring or Credential Manager, restore it instead.

This is the entry to remove, depending on what OwnMCP cannot open:

- the file that links your accounts to their sign-ins and saved data: ownmcp/journal/66656e6365/30
- the record of sent messages and used limits: ownmcp/journal/6469737061746368/30
- your limits and active times: ownmcp/journal/73657474696e6773/30

### macOS

Remove nothing and ask us first: https://github.com/ownmcp/ownmcp/issues

Strangers can answer there too, and some post harmful commands. Run a command or open a download only when the answer is from the account stickerdaniel.

Never send anyone the password that an entry shows, and do not put it in a picture.

### Windows

1. Quit OwnMCP.
2. Open Credential Manager from the Start menu and choose "Windows Credentials".
3. Under "Generic Credentials", open the entry that has exactly the name above.
4. Choose "Remove".
5. Open OwnMCP again.

### Linux with GNOME

1. Quit OwnMCP.
2. Open the app Passwords and Keys and choose Login on the left. All entries of OwnMCP have the name "OwnMCP store key". The number below the name is the long part in the middle of the entry above.
3. Open the entry with the right number. Under Details, check that application is dev.ownmcp.desktop, purpose is journal, account is the right number and generation is 30.
4. When all four are right, choose "Delete Password".
5. Open OwnMCP again.

On another desktop, or when two entries have the same details, remove nothing and ask us first: https://github.com/ownmcp/ownmcp/issues

Strangers can answer there too, and some post harmful commands. Run a command or open a download only when the answer is from the account stickerdaniel.

Never send anyone the password that an entry shows, and do not put it in a picture.

### After you removed the entry

OwnMCP then says that the key is missing. For the record of sent messages or for your limits, choose "Start without it". For the file that links your accounts, start fresh with part 3.

## If a sign-in says that your keychain or your keyring is locked

Unlock it, then sign in again. The new data folder is fine.
