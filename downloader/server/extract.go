package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os/exec"
	"sort"
	"strings"
	"time"
)

type option struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Kind        string `json:"kind"` // "video" | "audio"
	Ext         string `json:"ext"`
	Height      int    `json:"height,omitempty"`
	ApproxBytes int64  `json:"approxBytes,omitempty"`
}

type entry struct {
	Title     string  `json:"title"`
	URL       string  `json:"url"`
	Duration  float64 `json:"duration,omitempty"`
	Thumbnail string  `json:"thumbnail,omitempty"`
}

type extractResult struct {
	Title      string   `json:"title"`
	Thumbnail  string   `json:"thumbnail,omitempty"`
	Uploader   string   `json:"uploader,omitempty"`
	Platform   string   `json:"platform"`
	Duration   float64  `json:"duration,omitempty"`
	IsLive     bool     `json:"isLive,omitempty"`
	IsPlaylist bool     `json:"isPlaylist,omitempty"`
	Entries    []entry  `json:"entries,omitempty"`
	Options    []option `json:"options"`
}

// Resolution buckets, keyed by the short side like yt-dlp's own "res" sort.
var ladder = []int{144, 240, 360, 480, 720, 1080, 1440, 2160, 4320}

// The fixed menu a job may ask for. Clients pick an id; they never send flags.
func optionArgs(id string) ([]string, bool) {
	const videoSort = "vcodec:h264,acodec:aac"
	switch {
	case id == "best":
		return []string{"-f", "bv*+ba/b", "-S", "res," + videoSort, "--merge-output-format", "mp4"}, true
	case id == "a-m4a":
		return []string{"-f", "ba[acodec^=mp4a]/ba/b", "-x", "--audio-format", "m4a"}, true
	case id == "a-mp3":
		return []string{"-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "2"}, true
	case strings.HasPrefix(id, "v"):
		for _, h := range ladder {
			if id == fmt.Sprintf("v%d", h) {
				return []string{"-f", "bv*+ba/b", "-S", fmt.Sprintf("res:%d,%s", h, videoSort), "--merge-output-format", "mp4"}, true
			}
		}
	}
	return nil, false
}

func (s *server) baseArgs() []string {
	args := []string{
		"--ignore-config", "--no-warnings", "--no-color", "--no-playlist", "--force-ipv4",
		"--socket-timeout", "20", "--retries", "5",
		"--cache-dir", s.cacheDir, "--ffmpeg-location", s.ffmpegDir,
	}
	if s.cfg.deno != "" {
		args = append(args, "--js-runtimes", "deno:"+s.cfg.deno)
	}
	return args
}

// validateURL gives a clear error for obvious mistakes. The real guard against
// reaching the laptop's own network is the kernel-level deny list on the
// systemd unit, which also covers redirects and anything yt-dlp fetches later.
func validateURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 2048 {
		return "", fmt.Errorf("Paste a full link, starting with https://")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", fmt.Errorf("Paste a full link, starting with https://")
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") || strings.HasSuffix(host, ".ts.net") {
		return "", fmt.Errorf("That address is not on the public internet.")
	}
	if ip, err := netip.ParseAddr(host); err == nil && !isPublic(ip) {
		return "", fmt.Errorf("That address is not on the public internet.")
	}
	if ip := net.ParseIP(host); ip == nil && !strings.Contains(host, ".") {
		return "", fmt.Errorf("That address is not on the public internet.")
	}
	return u.String(), nil
}

func isPublic(ip netip.Addr) bool {
	ip = ip.Unmap()
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	return !netip.MustParsePrefix("100.64.0.0/10").Contains(ip)
}

// ytDlpError turns yt-dlp's stderr into one readable sentence.
func ytDlpError(stderr string, fallback string) string {
	lines := strings.Split(strings.TrimSpace(stderr), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "ERROR:") {
			continue
		}
		msg := strings.TrimSpace(strings.TrimPrefix(line, "ERROR:"))
		// "[youtube] abc123: Video unavailable" -> "Video unavailable"
		if strings.HasPrefix(msg, "[") {
			if i := strings.Index(msg, ": "); i > 0 {
				msg = msg[i+2:]
			}
		}
		if len(msg) > 300 {
			msg = msg[:300] + "…"
		}
		return msg
	}
	return fallback
}

func (s *server) handleExtract(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid request.")
		return
	}
	target, err := validateURL(req.URL)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	select {
	case s.extracts <- struct{}{}:
		defer func() { <-s.extracts }()
	default:
		writeError(w, http.StatusTooManyRequests, "The download server is busy. Try again in a few seconds.")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	args := append(s.baseArgs(), "-J", "--flat-playlist", "--", target)
	cmd := exec.CommandContext(ctx, s.cfg.ytDlp, args...)
	cmd.Env = s.childEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			writeError(w, http.StatusGatewayTimeout, "The site took too long to answer.")
			return
		}
		writeError(w, http.StatusUnprocessableEntity, ytDlpError(stderr.String(), "Could not read that link."))
		return
	}

	var info map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &info); err != nil {
		writeError(w, http.StatusBadGateway, "yt-dlp returned something unreadable.")
		return
	}
	writeJSON(w, http.StatusOK, summarize(info))
}

func str(m map[string]any, k string) string {
	v, _ := m[k].(string)
	return v
}

func num(m map[string]any, k string) float64 {
	v, _ := m[k].(float64)
	return v
}

func summarize(info map[string]any) extractResult {
	res := extractResult{
		Title:     str(info, "title"),
		Thumbnail: str(info, "thumbnail"),
		Uploader:  firstNonEmpty(str(info, "uploader"), str(info, "channel")),
		Platform:  firstNonEmpty(str(info, "extractor_key"), str(info, "extractor")),
		Duration:  num(info, "duration"),
	}
	res.IsLive, _ = info["is_live"].(bool)

	if raw, ok := info["entries"].([]any); ok || str(info, "_type") == "playlist" {
		res.IsPlaylist = true
		for _, e := range raw {
			m, ok := e.(map[string]any)
			if !ok {
				continue
			}
			link := firstNonEmpty(str(m, "webpage_url"), str(m, "url"))
			if !strings.HasPrefix(link, "http") {
				continue
			}
			ent := entry{Title: str(m, "title"), URL: link, Duration: num(m, "duration"), Thumbnail: str(m, "thumbnail")}
			if ent.Thumbnail == "" {
				if thumbs, ok := m["thumbnails"].([]any); ok && len(thumbs) > 0 {
					if t, ok := thumbs[len(thumbs)-1].(map[string]any); ok {
						ent.Thumbnail = str(t, "url")
					}
				}
			}
			res.Entries = append(res.Entries, ent)
			if len(res.Entries) == 200 {
				break
			}
		}
		res.Options = []option{}
		return res
	}

	res.Options = buildOptions(info)
	return res
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func bucketFor(short int) int {
	for _, h := range ladder {
		if short <= h+h/20 { // 1088 still counts as 1080
			return h
		}
	}
	return ladder[len(ladder)-1]
}

func buildOptions(info map[string]any) []option {
	formats, _ := info["formats"].([]any)
	videoSize := map[int]int64{} // bucket -> largest video stream seen
	var bestAudio int64
	hasVideo, hasAudio := false, false

	for _, f := range formats {
		m, ok := f.(map[string]any)
		if !ok {
			continue
		}
		size := int64(num(m, "filesize"))
		if size == 0 {
			size = int64(num(m, "filesize_approx"))
		}
		vcodec, acodec := str(m, "vcodec"), str(m, "acodec")
		w, h := int(num(m, "width")), int(num(m, "height"))
		if vcodec != "none" && (h > 0 || vcodec != "") {
			short := h
			if w > 0 && w < h {
				short = w
			}
			if short > 0 {
				hasVideo = true
				b := bucketFor(short)
				if size > videoSize[b] {
					videoSize[b] = size
				} else if _, seen := videoSize[b]; !seen {
					videoSize[b] = 0
				}
			}
		}
		if acodec != "none" && acodec != "" {
			hasAudio = true
			if vcodec == "none" && size > bestAudio {
				bestAudio = size
			}
		}
	}
	// Sites that list no formats (a single direct file) still download fine.
	if len(formats) == 0 {
		return []option{
			{ID: "best", Label: "Best quality", Kind: "video", Ext: "mp4"},
			{ID: "a-mp3", Label: "MP3", Kind: "audio", Ext: "mp3"},
		}
	}

	var opts []option
	if hasVideo {
		buckets := make([]int, 0, len(videoSize))
		for b := range videoSize {
			buckets = append(buckets, b)
		}
		sort.Sort(sort.Reverse(sort.IntSlice(buckets)))
		withAudio := func(n int64) int64 {
			if n == 0 {
				return 0
			}
			return n + bestAudio
		}
		top := buckets[0]
		opts = append(opts, option{ID: "best", Label: fmt.Sprintf("Best (%dp)", top), Kind: "video", Ext: "mp4", Height: top, ApproxBytes: withAudio(videoSize[top])})
		for _, b := range buckets[1:] {
			if len(opts) == 5 || b < 240 {
				break
			}
			opts = append(opts, option{ID: fmt.Sprintf("v%d", b), Label: fmt.Sprintf("%dp", b), Kind: "video", Ext: "mp4", Height: b, ApproxBytes: withAudio(videoSize[b])})
		}
	}
	if hasAudio || !hasVideo {
		opts = append(opts,
			option{ID: "a-m4a", Label: "M4A (original quality)", Kind: "audio", Ext: "m4a", ApproxBytes: bestAudio},
			option{ID: "a-mp3", Label: "MP3", Kind: "audio", Ext: "mp3"},
		)
	}
	return opts
}
