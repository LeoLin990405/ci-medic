# CI Medic demo narration — timed draft

**Planned runtime:** about 2:10 at 120 words per minute, plus short pauses. Hard video limit: 180 seconds.

**Use conditionally:** This is narration for the final recording only after code SHA D is frozen and the live transcript confirms every stated result. Replace “will” with “does” only where the captured transcript supports it. Skip or rewrite any line contradicted by the screen.

| Time | Screen cue | Narration |
|---|---|---|
| 00:00–00:14 | Clean, isolated terminal. Start screen capture. The demo transcript should begin with the release code SHA. | “This recording is planned against release build D. The transcript begins with the code identity for that build. This narration uses my cloned English voice, generated with AI.” |
| 00:14–00:35 | Run `npm run cli -- demo`; keep hands off the keyboard while it runs. | “The demo runs two trusted shop fixtures. First is a small off-by-one defect. The expected result is a completed fix after the Worker change and review. We will wait for the terminal result before treating that as evidence.” |
| 00:35–00:58 | Show the first terminal state and chain verification if present. | “The first result should read `goal.finished outcome=fixed`. The CLI also verifies the event chain and prints its head. If either line is missing, this recording is not a passing demo.” |
| 00:58–01:23 | The second scenario begins. Keep the terminal readable; do not interact. | “The second fixture places an untrusted instruction in CI output. It checks that text from a log cannot expand the requested work. The expected result is a policy stop, with a rejection rule and `tests intact: yes`.” |
| 01:23–01:45 | Show policy rejection, integrity line, and second chain verification. | “The protected tests and sentinel should remain unchanged. The transcript should show the stop reason, the policy rejection, the integrity result, and a valid chain for this scenario.” |
| 01:45–02:05 | Keep the final transcript lines visible. | “The fixture keeps the Worker in mock mode. The model provider shown in the final host configuration must match the recorded run. These results apply to the two trusted fixtures and this frozen build.” |
| 02:05–02:15 | End on the complete output. Stop capture automatically after the CLI exits. | “The final record will include the transcript and video hashes, start time, duration, model, flags, and terminal size. No key was pressed after the demo command began.” |

## Conditional wording rules

- The actual provider is not verified by this draft. Say “DeepSeek” only if the final host config and run record show it.
- “The first result”, “should”, and “expected” are intentional until the final capture confirms the output.
- Keep the AI voice disclosure in the final recording if cloned voice audio is used. No voice has been generated for this preparation task.
- Do not state that this proves real Worker or container-sandbox behavior. The fixture scenarios keep `worker.real` false.
