---
"@eventfabric/core": patch
---

`sleep()` takes its abort listener off the signal when it wakes normally, not only on abort. Runners sleep on one long-lived signal between every empty poll, so each sleep left a listener behind: an idle `AsyncProjectionRunner` gained about 7,200 an hour, and CPU and memory climbed steadily for as long as the process ran.
