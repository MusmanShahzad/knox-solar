Put your two Firebase files in this folder, then restart the server. File names don't matter.

First: https://console.firebase.google.com, "Create a project" (free; Google Analytics is not needed).

1. google-services.json
   In the project, add an Android app. Package name, exactly:  com.knoxsolar.app
   Press "Download google-services.json". Skip the remaining steps on that page.

2. The service account key
   Project settings (gear icon), "Service accounts" tab, "Generate new private key".
   KEEP THIS FILE PRIVATE. Anyone who has it can send alerts to your phone. Don't email, share or upload it.
