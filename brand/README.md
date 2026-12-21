# GetTomo · Visual identity 01

[Open the guide](GetTomo.pdf) or [make a graphic](templates/studio.html). The editor runs locally. Pick a layout, change the copy and download a PNG. Switching layouts resets the copy. Save any text you want to reuse before switching.

![Max, Alex and Luna](applications/gettomo-avatars.png)

## Choose a file

| Surface | File | Use |
| --- | --- | --- |
| App profile | [App icon](logo/app-icon.png) | Square 1024 px. Allow the platform to round the corners. |
| Website | [Primary](logo/horizontal-primary.svg) · [Reverse](logo/horizontal-reverse.svg) | Leave half a patch width around the logo. At widths under 200 px, use the stacked mark or patch. |
| Friend profile | [Alex](characters/alex-512.png) · [Max](characters/max-512.png) · [Luna](characters/luna-512.png) | Use the chibi reactions for everyday identities and these portraits for profiles. Use the team icon for the shared Slack bot. |
| Reactions | [Received](reactions/alex-128.png) · [Fixed](reactions/max-128.png) · [Reviewing](reactions/luna-128.png) | Transparent 128 px PNGs. Include a text update for decisions and status changes. |
| Project page | [Avatar banner](applications/gettomo-avatars.png) · [Wordmark banner](applications/gettomo-readme.png) | Use the text-free trio above the quick start. Keep all three faces in the frame. |
| Link preview | [Social preview](applications/gettomo-social.png) | Use the landscape card when the image needs a title. |
| Launch | [Poster](applications/gettomo-portrait.png) · [Header](applications/gettomo-header.png) | Use the portrait layout for narrow placements. |
| Team introductions | [Alex](applications/gettomo-alex.png) · [Max](applications/gettomo-max.png) · [Luna](applications/gettomo-luna.png) | 1080 px square role cards. |
| Implementation | [CSS](system/tokens.css) · [JSON](system/tokens.json) · [Icons](icons/) | Keep fonts next to the system folder. Use the SVG files as editable masters. |

## Creative brief

Design for a developer coordinating local coding agents through Paseo. In a terminal or a Slack thread, the reader needs to know who received the task, what changed and whether they have a decision to make. Give the group one double-chevron patch. Give each Friend one recognizable tool, accent and gesture. Use direct language, especially when progress is uncertain. Use GetTomo as the brand name. The kit previews the proposed `gettomo` command. For the current executable and setup, see the quick start in the project README.

Draw future characters against the [model sheet](characters/lineup.png). Keep the shared patch, crisp contours and flat shadows. Vary build, posture and gear. For a testing specialist, try a long inspection lamp and a low stance. Check the face at 48 px in square and circular crops. Keep the lead visible when cropping the [crew artwork](illustration/crew.png). Its side and lower edges are designed to meet the frame.

## Sources

- The approved character lineup and portraits are the reference set. Built-in ImageGen produced the character artwork. Keep the [character prompts](characters/prompts.md) and [crew and reaction prompts](illustration/prompts.md) with their respective PNGs. These files are flattened raster art.
- The wordmark and patch are custom SVG outlines. The shirt patch inspired the two downward chevrons. Use the supplied paths instead of typesetting the name.
- The fonts folder contains Latin webfonts and their SIL Open Font License files. Keep each license with the font. Anton, DM Sans and IBM Plex Mono came from the Fontsource packages.
- Edit the guide in [guide.html](guide.html). Print in Chrome at 100% using the specified page size with backgrounds on and headers off. The [studio](templates/studio.html) is a standalone HTML file with embedded fonts and art. It does not upload files or save changes to the bot.
- These are digital RGB assets. The message examples illustrate proposed usage. Installing the identity, changing Slack profiles and publishing graphics are separate steps.
