# Update test fixtures

- `gateway-bridge-0.3.0.bin`: the Gateway cockpit side's (PanelBridge, node 0) app image from the
  OpenSkyhawk `firmware-v0.3.0` release (`openskyhawk-firmware-0.3.0.zip`,
  `gateway/gateway-bridge-0.3.0.bin`). 34,452 bytes, SHA-256
  `2c28206fd75495bf8a36efa9c624ec31f7d3964beb3e670b806053d7bb39bc16` as the release's
  `manifest.json` records it. GPL-2.0-only, like the firmware it comes from. The identity-block
  tests read it (#187).
- `pdu-left-0.3.0.bin`: the left console's PDU (node 3) app image from the same release
  (`pdu-left/pdu-left-0.3.0.bin`). 33,084 bytes, SHA-256
  `503b8d47b072f833e26cdd6904f7f618f4874c3297a8000c077c10c64b255fdd` as the release's
  `manifest.json` records it. GPL-2.0-only. The board update tests stage it (#175).
