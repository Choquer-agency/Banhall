BANHALL DOCUMENT UPLOADER
=========================

What it does
  Scans the folder that holds your client applications (usually a folder
  named "Applications" inside OneDrive or SharePoint) and sends copies of
  past PDs, interview transcripts and supporting files (Word, PDF, text,
  transcripts, and Excel or CSV spreadsheets) into the Banhall app's review
  queue. It never changes, moves, or deletes anything on your computer.
  Nothing enters the AI until it is reviewed and approved inside the app.

  It is built for the whole Applications folder: hundreds of company
  folders and tens of thousands of files. It asks Banhall first which files
  it already has, using only names, sizes and dates, so a file Banhall has
  is never opened and OneDrive never downloads it. Only new or changed
  files are read and sent, 5 at a time.

How to run it
  On Windows:  double-click  Run-Uploader.bat
               OR drag one or more folders onto Run-Uploader.bat to upload
               exactly those folders (e.g. a client's whole folder, or its
               PDs / Drafts / Supporting Documents folders together).
  On Mac:      double-click  Run-Uploader.command
               (if macOS blocks it: right-click the file, choose Open, then Open)

  Any folder you choose or drag that sits under your Applications folder
  keeps its client and fiscal-year labels automatically: the whole
  Applications folder, one client, one fiscal year, or a folder deeper down.

  1. It shows how many documents it found, then "Labels:" lines naming the
     client and fiscal year it will file them under, with a count: up to
     five, then a count of the rest. Check those look right.
     If the folder you chose has no "Applications" folder above it, the
     script treats it as the folder that holds your client folders. When
     that cannot be right (documents sit too close to that folder to have
     a client and fiscal year, or the folder right inside it is itself your
     Applications folder) it says which folder to choose instead and stops
     without uploading anything.
  2. On Windows, when the folder holds more than one company folder, it
     asks whether to send all of them (a) or pick some (p). To pick, type
     the numbers or names from the list it shows, separated by commas, for
     example  1, 4, 7-9
  3. Type  y  and press Enter to send. If it found more than 100, it offers
     a TEST batch first: type  t  to send just the first 100 and check them
     in the app, or  a  to send everything.
  4. It shows one progress line: files sent, how much data, and about how
     long is left. You can close the window or press Ctrl+C at any time.
     Run it again later and it carries on where it stopped: files already
     finished are skipped without sending them again. It asks Banhall once
     more about files it sent, or found already there, in an earlier run
     (names, sizes and dates only), and sends again any file Banhall could
     not use.
  5. When it finishes, it prints a summary: how many files were added, how
     many Banhall already had, and how many were not taken in, with the
     reason for each.

Files not taken in
  Every file it leaves out is listed in skipped-files.csv next to the script
  (open it in Excel) and in Banhall's Import page, with the reason:
    - a type Banhall does not take in (images, drawings, and so on)
    - too large: over 50 MB for PDFs, over 15 MB for everything else
      (spreadsheets included)
    - empty, or a system, temporary or link file
    - in a folder that is left out (see below)
    - could not be read on this computer, or could not be sent after 4 tries
      (these are tried again on the next run)
    - a folder it could not open (no access, or a path over 260 characters
      on Windows): the folder is listed, and the summary says how many
    - reading the file took over 10 minutes, for example while OneDrive is
      paused (tried again on the next run). When several files in a row do
      this, the run stops and asks you to check OneDrive first.
    - on a Mac, a file whose name has a tab, a line break or another
      character Banhall cannot read in it: rename it and run again
    - refused by Banhall, with Banhall's reason (a reason that can pass,
      such as a file still being saved, is tried again on the next run)
    - deleted or rejected earlier in Banhall: put it back from Deleted in
      the app instead of sending it again

Folders left out
  Company folders (the folders directly inside your Applications folder)
  whose name contains "template", "potential" or "archive" are left out,
  for example "Client Template" or "Potential client engagement". Folders
  inside a company are always sent, so a company's own "Archive" folder of
  past PDs is sent. To change the list, open uploader-config.json in
  Notepad or TextEdit and add a line such as
    "excludeFolders": "template, archive",
  or  "excludeFolders": "none",  to send every folder.
  When you choose one company folder (or a folder inside one), nothing in
  it is left out by name, even when the company is called "Archive".

Disk space (Windows, OneDrive "online only" files)
  When a file was online-only before the run, the uploader has to download
  it to read it. Right after it is sent, the uploader marks it online-only
  again, so OneDrive frees that space and a big folder never fills your
  disk. The file itself is not changed. This is on by default. To keep the
  downloaded copies on this computer, add this line to uploader-config.json:
    "freeUpSpace": false,
  Files you keep "always on this device" are never touched.

One run at a time
  If the uploader is already running from this folder, a second copy stops
  at once and says so. Let the first one finish, or close its window, then
  run it again.

Other settings (uploader-config.json, all optional)
  "parallel": 5      how many files are sent at once (1 to 6). Lower it on
                     a slow connection.

If it says it found 0 documents
  It prints a short breakdown right underneath the count: how many files it
  walked, how many it skipped and why, how many it could not read, which file
  types it did see, and whether the folder sits inside your OneDrive sync
  folder. The same lines are saved to upload-log.txt, each one starting with
  SCAN. Send that file to the dev team: it describes what the scan saw
  without naming any of your documents. If the script says it could not write
  upload-log.txt, send a screenshot of the window instead. The same lines are
  on screen.

If it can't find your folder
  Open uploader-config.json in Notepad/TextEdit and put the full folder
  path in "root", then save and run again. Examples:
    Windows: "root": "C:\\Users\\writer\\OneDrive - Banhall\\Applications"
             (use double backslashes)
    Mac:     "root": "/Users/writer/Library/CloudStorage/OneDrive-Banhall/Applications"
    A SharePoint library synced outside OneDrive, with a numbered folder:
             "root": "C:\\Users\\writer\\Firm Ltd\\Production - Documents\\1. Applications"
  Point it at a folder, not at a single document. If you point it at a file
  it says "That path is a file, not a folder" and stops. The folder should
  be your Applications folder or one inside it, so the client and
  fiscal-year labels come out right.

Files it writes next to the script
  upload-log.txt           what happened in the last run
  skipped-files.csv        the files not taken in, with reasons
  upload-done-....txt      the files already finished, so a re-run skips
                           them. Delete it to make the next run ask Banhall
                           about every file again.
  skips-sent-....txt       the files left out that Banhall was already told
                           about, so a re-run does not send the list again.
                           Delete it to send the whole list again.

Questions / anything unexpected
  Contact the dev team and send them upload-log.txt and skipped-files.csv
  from next to the script. The log records each run: one line per file that
  was sent, already there, or not taken in, the LABELS lines shown before
  you typed y, any WARN note, a REFUSED line when the script stopped because
  of the folder you chose, and the SCAN lines from a run that found nothing.
