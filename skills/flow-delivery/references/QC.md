# QC commands (ffprobe / ffmpeg)

Replace `film.mp4` with the final file. All checks are read-only. ffmpeg prints its measurements on
stderr, so `2>&1` is part of each command.

## Format
```bash
ffprobe -v error -show_entries stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,sample_rate -show_entries format=duration -of compact film.mp4
```
Expect: video h264, yuv420p, the platform's frame size; audio aac at 48000 Hz; duration as planned.
No audio stream = FAIL.

## Faststart (web playback starts before the whole file loads)
```bash
ffprobe -v trace film.mp4 2>&1 | grep -m2 -oE "type:'(moov|mdat)'"
```
`moov` must come first. Fix: `ffmpeg -i film.mp4 -c copy -movflags +faststart film-fast.mp4`.

## Loudness
```bash
ffmpeg -hide_banner -nostats -i film.mp4 -af ebur128=peak=true -f null - 2>&1 | grep -A15 "Summary:"
```
Read `I:` (integrated, LUFS) and `Peak:` under True peak (dBFS). FAIL if I is more than 1 LU from the
target or the true peak is above -1 dBFS. Fix: `flow_assemble` with `loudness`.

## Black frames
```bash
ffmpeg -hide_banner -nostats -i film.mp4 -vf blackdetect=d=0.05:pix_th=0.10 -an -f null - 2>&1 | grep blackdetect
```
Each line gives black_start / black_end. Only intended fades may appear. A black stretch ending at the
film's duration = a black tail (WARN; trim it unless it is a fade-out the user wanted).

## Frozen frames (hitches at joins)
```bash
ffmpeg -hide_banner -nostats -i film.mp4 -vf freezedetect=n=0.003:d=0.06 -an -f null - 2>&1 | grep freeze_
```
A freeze_start close to a join time (the sum of the clip lengths so far) is a hitch: FAIL. An
`end_hold` or a deliberate still is fine.

## Silences
```bash
ffmpeg -hide_banner -nostats -i film.mp4 -af silencedetect=n=-50dB:d=2 -vn -f null - 2>&1 | grep silence_
```
Any silence over 2 s that is not intended: WARN.

## Stills for the eye checks
```bash
ffmpeg -hide_banner -v error -ss 3.5 -i film.mp4 -frames:v 1 check-3.5s.png
ffmpeg -hide_banner -v error -i film.mp4 -vf "fps=1,scale=360:-2,tile=6x4" -frames:v 1 contact.png
```
The first grabs one moment (a caption, the watermark corner); the second makes a contact sheet of one
frame a second. Look at them: safe zones, captions over faces, the bottom-right corner.
