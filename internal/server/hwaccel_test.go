// SPDX-License-Identifier: MIT

package server

import (
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/JohanLindvall/Mediator/internal/library"
)

// After tone-mapping on the processor, hwupload needs an explicit device.
// The startup proof already has one; a real hardware decode must use the
// same device for its filters or every HDR conversion fails before a frame.
func TestVAAPIDecoderAndFiltersShareDevice(t *testing.T) {
	args := videoEngines[0].input("/dev/dri/renderD128")
	value := func(flag string) string {
		i := slices.Index(args, flag)
		if i < 0 || i+1 == len(args) {
			return ""
		}
		return args[i+1]
	}
	device := value("-filter_hw_device")
	if device == "" || value("-hwaccel_device") != device || value("-init_hw_device") != "vaapi="+device+":/dev/dri/renderD128" {
		t.Fatalf("decoder and upload filters need the same named VAAPI device: %v", args)
	}
}

// Optional hardware integration: unlike the startup proof's generated
// frames, these frames come from the production decoder arguments.
func TestVAAPIToneMapsDecodedHDR(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not installed")
	}
	engine := &videoEngines[0]
	dev := ""
	for _, candidate := range renderNodes() {
		if hwProveToneMap(ffmpeg, engine, candidate) == nil {
			dev = candidate
			break
		}
	}
	if dev == "" {
		t.Skip("no VAAPI device with tone-mapping support")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "clip.mkv")
	writeHEVCHDR(t, path)
	args := append(ffmpegBase(), engine.input(dev)...)
	args = append(args, "-i", path, "-map", pictureMap, "-frames:v", "5", "-an")
	args = append(args, engine.encode(dev, 320, quality{}, tonemapSoftware)...)
	args = append(args, "-f", "mpegts", "pipe:1")
	cmd := exec.Command(ffmpeg, args...)
	var diagnostics strings.Builder
	cmd.Stderr = &diagnostics
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("tone-mapping decoded HDR: %v: %s", err, diagnostics.String())
	}
	// An encoder reporting success with no picture is not a working path.
	if len(out) < 188 || out[0] != 0x47 {
		t.Fatalf("no transport stream produced: %d bytes", len(out))
	}
}

// Which pictures go to the hardware. The list is short on purpose: a codec
// the video engine cannot decode fails silently and completely — a DivX file
// produced no frames at all — and those old codecs are exactly the ones most
// likely to need converting, so being wrong about one is worse than being
// slow about it.
func TestHardwareOnlyForWhatItDecodes(t *testing.T) {
	for _, c := range []struct {
		codec string
		want  bool
	}{
		{"h264", true},
		{"hevc", true},
		{"mpeg2video", true}, // a DVD, which also wants the deinterlacer
		{"vp9", true},
		{"vp8", true},
		// The ones measured or known not to: MPEG-4 part 2 decoded nothing.
		{"mpeg4", false},
		{"msmpeg4v3", false},
		{"wmv3", false},
		{"vc1", false},
		{"av1", false},
		// Nobody has probed it, so nobody knows. Software.
		{"", false},
	} {
		if got := videoEngines[0].decodes[c.codec]; got != c.want {
			t.Errorf("%q: hardware %v, want %v", c.codec, got, c.want)
		}
	}
}

// The frames have to stay on the hardware. Without this the decoder's output
// is copied back to system memory for the filters, and the copying costs more
// than the hardware saved: the same clip measured 5.5 times real time with
// the frames left alone and 0.37 with them brought back.
func TestHardwareKeepsFramesWhereTheyAre(t *testing.T) {
	args := strings.Join(videoEngines[0].input("/dev/dri/renderD128"), " ")
	if !strings.Contains(args, "-hwaccel_output_format vaapi") {
		t.Errorf("input args %q do not keep the frames on the device", args)
	}
	if !strings.Contains(args, "/dev/dri/renderD128") {
		t.Errorf("input args %q name no device", args)
	}
	// Render nodes only: the card node drives the display and wants
	// privileges a media server has no business holding.
	for _, d := range renderNodes() {
		if strings.Contains(d, "card") {
			t.Errorf("%q is not a render node", d)
		}
	}
}

// Deinterlacing has to happen on the hardware too — bwdif works on frames in
// system memory, which these are not — and only where the file says it is
// needed, which is what auto=1 means.
func TestHardwareScalesAndDoesNotDeinterlace(t *testing.T) {
	args := videoEngines[0].encode("/dev/dri/renderD128", 1920, quality{}, "")
	var vf string
	for i, a := range args {
		if a == "-vf" && i+1 < len(args) {
			vf = args[i+1]
		}
	}
	if vf == "" {
		t.Fatal("no filter chain")
	}
	// No deinterlacer, where the software chain has one: nothing that
	// reaches the hardware can be interlaced — interlacing is a
	// standard-definition and 1080i habit, all far below the pixel rate
	// that sends work here — and the filter itself fails on the driver this
	// was measured on, taking the conversion with it.
	if strings.Contains(vf, "deinterlace_vaapi") {
		t.Errorf("chain %q deinterlaces; see the note on the recipe", vf)
	}
	if !strings.Contains(vf, "scale_vaapi=w='min(1920,iw)'") {
		t.Errorf("chain %q does not cap the width", vf)
	}
	// Never wider than it was: min(), not a bare width, or a phone clip
	// would be blown up to 1920 and cost more to send than it is worth.
	if strings.Contains(vf, "w=1920:") {
		t.Errorf("chain %q would enlarge a small picture", vf)
	}
	if !strings.Contains(strings.Join(args, " "), "h264_vaapi") {
		t.Error("the encoder is not the hardware one")
	}
}

// Every backend has to be coherent even though only one of them can be
// measured here. What cannot be checked without the hardware is checked
// against itself: each is proved by a real conversion before it is used, so
// a wrong definition costs a machine its hardware and nothing more — but a
// definition that is wrong in these ways would be wrong everywhere.
func TestEveryEngineIsWellFormed(t *testing.T) {
	seen := map[string]bool{}
	for _, e := range videoEngines {
		t.Run(e.name, func(t *testing.T) {
			if seen[e.name] {
				t.Fatalf("two engines called %q", e.name)
			}
			seen[e.name] = true
			if e.devices == nil || e.input == nil || e.encode == nil {
				t.Fatal("an engine is missing one of its three parts")
			}
			if len(e.decodes) == 0 {
				t.Error("an engine that decodes nothing would never be used")
			}
			// The old codecs stay off every list: hardware that cannot
			// decode one produces no frames at all, silently.
			for _, bad := range []string{"mpeg4", "msmpeg4v3", "wmv3", "vc1", ""} {
				if e.decodes[bad] {
					t.Errorf("%q is not safe to send to hardware", bad)
				}
			}
			args := strings.Join(e.encode("/dev/x", 1920, quality{}, ""), " ")
			if !strings.Contains(args, "-c:v") {
				t.Error("no encoder")
			}
			if !strings.Contains(args, "min(1920,iw)") {
				t.Errorf("chain %q does not cap the width without enlarging", args)
			}
			if !strings.Contains(args, "-vf") {
				t.Error("no filter chain")
			}
		})
	}
}

// The order is the order they are tried in, and it is deliberate: the one
// measured on real hardware here comes first.
func TestVAAPIIsTriedFirst(t *testing.T) {
	if videoEngines[0].name != "vaapi" {
		t.Errorf("first engine is %q; the measured one should lead", videoEngines[0].name)
	}
}

// Hardware is not simply better, and this is where that is decided. A DVD
// converts at three times real time in software and spends 0.8 Mbit/s; the
// graphics hardware does ten times and spends 4.3, which is five times the
// bytes for speed nobody needed. A 4K60 phone clip converts at 0.41 in
// software, which is a film that stalls for ever. So the line is drawn by
// how much picture there is to get through.
func TestHardwareOnlyWhereSoftwareCannotCope(t *testing.T) {
	for _, c := range []struct {
		name string
		it   library.Item
		want bool
	}{
		// Measured at 0.41 of real time in software: unplayable.
		{"4K60 from a phone", library.Item{Width: 3840, Height: 2160, FPS: 59.94}, true},
		{"4K30", library.Item{Width: 3840, Height: 2160, FPS: 30}, true},
		// Measured at three times real time, and five times smaller.
		{"a PAL DVD", library.Item{Width: 720, Height: 576, FPS: 25}, false},
		{"1080p24 film", library.Item{Width: 1920, Height: 1080, FPS: 23.976}, false},
		{"1080p30", library.Item{Width: 1920, Height: 1080, FPS: 30}, false},
		// Just over the line, deliberately: 1080p60 is where software starts
		// to be thin on a machine doing anything else.
		{"1080p60", library.Item{Width: 1920, Height: 1080, FPS: 60}, true},
		// Nobody has probed it, so nobody knows what it is.
		{"unprobed", library.Item{}, false},
		{"no frame rate", library.Item{Width: 3840, Height: 2160}, false},
		{"no size", library.Item{FPS: 60}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := hwWorthIt(c.it); got != c.want {
				t.Errorf("hardware %v, want %v", got, c.want)
			}
		})
	}
}

// A wide-colour picture is tone-mapped on the way through, and an ordinary
// one is not: an H.264 stream that says it is BT.2020 with a perceptual
// curve is refused outright by some players, and putting a tone-mapper in
// front of a picture that is already BT.709 would drain the colour out of
// every ordinary film.
func TestHardwareToneMapsOnlyWideColour(t *testing.T) {
	plain := strings.Join(videoEngines[0].encode("/dev/dri/renderD128", 1920, quality{}, ""), " ")
	wide := strings.Join(videoEngines[0].encode("/dev/dri/renderD128", 1920, quality{}, tonemapSoftware), " ")
	if strings.Contains(plain, "tonemap") {
		t.Errorf("an ordinary picture is tone-mapped: %s", plain)
	}
	if !strings.Contains(wide, "tonemap=") {
		t.Errorf("a wide-colour picture is not tone-mapped: %s", wide)
	}
	// The scale comes *first*, then the frames come down for the tone-map:
	// it is the processor's work, and what it is handed should be a 1080p
	// frame rather than a 4K one — the difference between 0.86 and 0.15 of
	// real time, measured. So the tone-map's index is the greater.
	if i, j := strings.Index(wide, "tonemap="), strings.Index(wide, "scale_vaapi"); i < 0 || j < 0 || i < j {
		t.Errorf("the chain is out of order: %s", wide)
	}
	for _, want := range []string{"hwdownload", "hwupload", "format=p010"} {
		if !strings.Contains(wide, want) {
			t.Errorf("the tone-map has no way to reach the processor (%s): %s", want, wide)
		}
	}
	if strings.Contains(wide, "tonemap_vaapi") {
		t.Errorf("the engine's own tone-mapper is back; it writes blank frames: %s", wide)
	}
	// And the stream says what it now is, whichever way it got there.
	if got := strings.Join(convertColourArgs(true), " "); !strings.Contains(got, "bt709") {
		t.Errorf("the output is not described as ordinary colour: %q", got)
	}
	if convertColourArgs(false) != nil {
		t.Error("an ordinary picture is relabelled for no reason")
	}
}
