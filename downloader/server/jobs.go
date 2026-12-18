package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type job struct {
	mu sync.Mutex

	id, ip, url, option, dir string
	state                    string // queued | downloading | processing | done | error | canceled
	stage                    string // yt-dlp postprocessor name while processing
	part                     int
	formatID                 string
	downloaded, total        int64
	speed                    float64
	file                     string
	size                     int64
	errMsg                   string
	finished                 time.Time
	cancel                   context.CancelFunc
}

type jobView struct {
	ID         string  `json:"id"`
	State      string  `json:"state"`
	Stage      string  `json:"stage,omitempty"`
	Part       int     `json:"part,omitempty"`
	Downloaded int64   `json:"downloaded,omitempty"`
	Total      int64   `json:"total,omitempty"`
	Speed      float64 `json:"speed,omitempty"`
	Filename   string  `json:"filename,omitempty"`
	Size       int64   `json:"size,omitempty"`
	Error      string  `json:"error,omitempty"`
}

func (j *job) view() jobView {
	j.mu.Lock()
	defer j.mu.Unlock()
	v := jobView{ID: j.id, State: j.state, Stage: j.stage, Part: j.part, Downloaded: j.downloaded,
		Total: j.total, Speed: j.speed, Size: j.size, Error: j.errMsg}
	if j.file != "" {
		v.Filename = filepath.Base(j.file)
	}
	return v
}

func (j *job) active() bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.state == "queued" || j.state == "downloading" || j.state == "processing"
}

type server struct {
	cfg       config
	jobsDir   string
	cacheDir  string
	ffmpegDir string
	extracts  chan struct{}
	version   string

	mu   sync.Mutex
	jobs map[string]*job
}

func newServer(cfg config, jobsDir string) *server {
	s := &server{
		cfg:      cfg,
		jobsDir:  jobsDir,
		cacheDir: filepath.Join(cfg.workDir, "cache"),
		extracts: make(chan struct{}, cfg.maxExtracts),
		jobs:     map[string]*job{},
	}
	// yt-dlp reads --ffmpeg-location as a path (a bare "ffmpeg" is not looked
	// up on PATH). Without ffmpeg it silently skips merging and serves a
	// video stream with no audio, so refuse to start instead.
	ffmpeg, err := exec.LookPath(cfg.ffmpeg)
	if err != nil {
		log.Fatalf("ffmpeg not found (%s): %v", cfg.ffmpeg, err)
	}
	if abs, err := filepath.Abs(ffmpeg); err == nil {
		ffmpeg = abs
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(ffmpeg), "ffprobe")); err != nil {
		log.Fatalf("ffprobe not found next to %s", ffmpeg)
	}
	s.ffmpegDir = filepath.Dir(ffmpeg)

	out, err := exec.Command(cfg.ytDlp, "--version").Output()
	if err == nil {
		s.version = strings.TrimSpace(string(out))
	} else {
		s.version = "missing"
	}
	return s
}

func (s *server) ytDlpVersion() string { return s.version }

// childEnv keeps yt-dlp, deno and ffmpeg inside the work directory.
func (s *server) childEnv() []string {
	return []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=" + s.cfg.workDir,
		"XDG_CACHE_HOME=" + s.cacheDir,
		"DENO_DIR=" + filepath.Join(s.cacheDir, "deno"),
		"LANG=C.UTF-8",
	}
}

func (s *server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	running := 0
	for _, j := range s.jobs {
		if j.active() {
			running++
		}
	}
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "ytDlp": s.version, "running": running, "maxJobs": s.cfg.maxJobs,
		"accepting": freeBytes(s.jobsDir) >= s.cfg.minFreeBytes,
	})
}

func newID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *server) handleCreateJob(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL    string `json:"url"`
		Option string `json:"option"`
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
	if _, ok := optionArgs(req.Option); !ok {
		writeError(w, http.StatusBadRequest, "Unknown download option.")
		return
	}
	if freeBytes(s.jobsDir) < s.cfg.minFreeBytes {
		writeError(w, http.StatusServiceUnavailable, "The download server is low on disk space. Try again later.")
		return
	}

	ip := clientIP(r)
	s.mu.Lock()
	running, mine := 0, 0
	for _, j := range s.jobs {
		if j.active() {
			running++
			if j.ip == ip {
				mine++
			}
		}
	}
	if mine >= s.cfg.maxJobsPerIP {
		s.mu.Unlock()
		writeError(w, http.StatusTooManyRequests, "You already have a download running. Wait for it to finish.")
		return
	}
	if running >= s.cfg.maxJobs {
		s.mu.Unlock()
		writeError(w, http.StatusTooManyRequests, "The download server is busy. Try again in a minute.")
		return
	}
	j := &job{id: newID(), ip: ip, url: target, option: req.Option, state: "queued"}
	j.dir = filepath.Join(s.jobsDir, j.id)
	s.jobs[j.id] = j
	s.mu.Unlock()

	go s.run(j)
	writeJSON(w, http.StatusAccepted, j.view())
}

func (s *server) lookup(w http.ResponseWriter, r *http.Request) *job {
	s.mu.Lock()
	j := s.jobs[r.PathValue("id")]
	s.mu.Unlock()
	if j == nil {
		writeError(w, http.StatusNotFound, "That download has expired. Start it again.")
	}
	return j
}

func (s *server) handleJobStatus(w http.ResponseWriter, r *http.Request) {
	if j := s.lookup(w, r); j != nil {
		writeJSON(w, http.StatusOK, j.view())
	}
}

func (s *server) handleCancelJob(w http.ResponseWriter, r *http.Request) {
	j := s.lookup(w, r)
	if j == nil {
		return
	}
	j.mu.Lock()
	if j.cancel != nil {
		j.cancel()
	}
	if j.state == "queued" || j.state == "downloading" || j.state == "processing" {
		j.state = "canceled"
	}
	j.mu.Unlock()
	writeJSON(w, http.StatusOK, j.view())
}

var contentTypes = map[string]string{
	".mp4": "video/mp4", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".webm": "video/webm",
	".mkv": "video/x-matroska", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".flac": "audio/flac",
	".wav": "audio/wav", ".mov": "video/quicktime",
}

func (s *server) handleJobFile(w http.ResponseWriter, r *http.Request) {
	j := s.lookup(w, r)
	if j == nil {
		return
	}
	j.mu.Lock()
	state, path := j.state, j.file
	j.mu.Unlock()
	if state != "done" || path == "" {
		writeError(w, http.StatusConflict, "That download is not ready yet.")
		return
	}
	f, err := os.Open(path)
	if err != nil {
		writeError(w, http.StatusGone, "That download has expired. Start it again.")
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		writeError(w, http.StatusGone, "That download has expired. Start it again.")
		return
	}
	name := filepath.Base(path)
	ascii := strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' {
			return '_'
		}
		return r
	}, name)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, ascii, url.PathEscape(name)))
	if ct, ok := contentTypes[strings.ToLower(filepath.Ext(name))]; ok {
		w.Header().Set("Content-Type", ct)
	} else if ct := mime.TypeByExtension(filepath.Ext(name)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, st.ModTime(), f)
}

func (s *server) fail(j *job, msg string) {
	j.mu.Lock()
	if j.state != "canceled" {
		j.state, j.errMsg = "error", msg
	}
	j.finished = time.Now()
	j.mu.Unlock()
	_ = os.RemoveAll(j.dir)
}

// Progress lines yt-dlp prints for us (see --progress-template below).
const (
	dlPrefix   = "OMNI|dl|"
	ppPrefix   = "OMNI|pp|"
	filePrefix = "OMNI|file|"
)

func parseInt(s string) int64 {
	n, _ := strconv.ParseFloat(s, 64) // "NA" -> 0
	return int64(n)
}

func (s *server) run(j *job) {
	optArgs, _ := optionArgs(j.option)
	if err := os.MkdirAll(j.dir, 0o750); err != nil {
		s.fail(j, "Could not prepare the download.")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), s.cfg.jobTimeout)
	defer cancel()
	j.mu.Lock()
	if j.state == "canceled" {
		j.mu.Unlock()
		s.fail(j, "")
		return
	}
	j.cancel, j.state = cancel, "downloading"
	j.mu.Unlock()

	args := append(s.baseArgs(), optArgs...)
	args = append(args,
		"--match-filter", fmt.Sprintf("!is_live & duration <=? %d", s.cfg.maxDurationSeconds),
		"--max-filesize", strconv.FormatInt(s.cfg.maxFileBytes, 10),
		"--concurrent-fragments", "4", "--no-mtime",
		"-P", "home:"+j.dir, "-P", "temp:"+filepath.Join(j.dir, "tmp"),
		"-o", "%(title).150B [%(id)s].%(ext)s",
		"--progress", "--newline",
		"--progress-template", "download:"+dlPrefix+"%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(info.format_id)s",
		"--progress-template", "postprocess:"+ppPrefix+"%(progress.postprocessor)s|%(progress.status)s",
		"--print", "after_move:"+filePrefix+"%(filepath)s",
		"--", j.url,
	)
	cmd := exec.CommandContext(ctx, s.cfg.ytDlp, args...)
	cmd.Env = s.childEnv()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// Kill the whole group: yt-dlp, ffmpeg and deno.
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 5 * time.Second

	pr, pw, err := os.Pipe()
	if err != nil {
		s.fail(j, "Could not start yt-dlp.")
		return
	}
	cmd.Stdout, cmd.Stderr = pw, pw
	if err := cmd.Start(); err != nil {
		pw.Close()
		pr.Close()
		s.fail(j, "yt-dlp is not installed on the download server.")
		return
	}
	pw.Close()

	stopWatch := make(chan struct{})
	tooBig := make(chan struct{}, 1)
	go s.watchSize(j, cancel, stopWatch, tooBig)

	var tail []string // last non-progress lines, for the error message
	var printed string
	scan := bufio.NewScanner(pr)
	scan.Buffer(make([]byte, 64<<10), 1<<20)
	for scan.Scan() {
		line := scan.Text()
		switch {
		case strings.HasPrefix(line, dlPrefix):
			p := strings.Split(strings.TrimPrefix(line, dlPrefix), "|")
			if len(p) < 6 {
				continue
			}
			j.mu.Lock()
			if p[5] != j.formatID {
				j.formatID, j.part = p[5], j.part+1
			}
			j.state, j.stage = "downloading", ""
			j.downloaded = parseInt(p[1])
			if t := parseInt(p[2]); t > 0 {
				j.total = t
			} else {
				j.total = parseInt(p[3])
			}
			j.speed, _ = strconv.ParseFloat(p[4], 64)
			j.mu.Unlock()
		case strings.HasPrefix(line, ppPrefix):
			p := strings.Split(strings.TrimPrefix(line, ppPrefix), "|")
			j.mu.Lock()
			j.state, j.stage = "processing", p[0]
			j.mu.Unlock()
		case strings.HasPrefix(line, filePrefix):
			printed = strings.TrimPrefix(line, filePrefix)
		default:
			tail = append(tail, line)
			if len(tail) > 30 {
				tail = tail[1:]
			}
		}
	}
	_, _ = io.Copy(io.Discard, pr)
	pr.Close()
	waitErr := cmd.Wait()
	close(stopWatch)

	j.mu.Lock()
	canceled := j.state == "canceled"
	j.mu.Unlock()
	switch {
	case canceled:
		s.fail(j, "")
		return
	case len(tooBig) > 0:
		s.fail(j, fmt.Sprintf("The file is larger than the %d GB limit.", s.cfg.maxFileBytes>>30))
		return
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		s.fail(j, "The download took too long and was stopped.")
		return
	case waitErr != nil:
		msg := ytDlpError(strings.Join(tail, "\n"), "The download failed.")
		log.Printf("job %s failed: %v: %s", j.id, waitErr, msg)
		s.fail(j, msg)
		return
	}

	file := s.resolveOutput(j.dir, printed)
	if file == "" {
		s.fail(j, fmt.Sprintf("Nothing was downloaded. Live streams and videos over %d hours are not supported.", s.cfg.maxDurationSeconds/3600))
		return
	}
	st, err := os.Stat(file)
	if err != nil {
		s.fail(j, "The download failed.")
		return
	}
	_ = os.RemoveAll(filepath.Join(j.dir, "tmp"))
	j.mu.Lock()
	j.state, j.stage, j.file, j.size, j.finished = "done", "", file, st.Size(), time.Now()
	j.mu.Unlock()
}

// resolveOutput trusts yt-dlp's printed path only if it is inside the job
// directory; otherwise it falls back to the largest finished file there.
func (s *server) resolveOutput(dir, printed string) string {
	if printed != "" {
		if abs, err := filepath.Abs(printed); err == nil && strings.HasPrefix(abs, dir+string(os.PathSeparator)) {
			if st, err := os.Stat(abs); err == nil && st.Mode().IsRegular() {
				return abs
			}
		}
	}
	var best string
	var bestSize int64
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if !e.Type().IsRegular() || strings.HasSuffix(e.Name(), ".part") || strings.HasSuffix(e.Name(), ".ytdl") {
			continue
		}
		if info, err := e.Info(); err == nil && info.Size() > bestSize {
			best, bestSize = filepath.Join(dir, e.Name()), info.Size()
		}
	}
	return best
}

// watchSize enforces the size cap even when the site gives no size up front,
// and stops a job if the disk runs low (the trading bot shares this disk).
func (s *server) watchSize(j *job, cancel context.CancelFunc, stop <-chan struct{}, tooBig chan<- struct{}) {
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			var total int64
			_ = filepath.WalkDir(j.dir, func(_ string, d fs.DirEntry, err error) error {
				if err == nil && d.Type().IsRegular() {
					if info, err := d.Info(); err == nil {
						total += info.Size()
					}
				}
				return nil
			})
			// Merging briefly holds both streams plus the output.
			if total > s.cfg.maxFileBytes*2+(256<<20) || freeBytes(j.dir) < s.cfg.minFreeBytes/2 {
				tooBig <- struct{}{}
				cancel()
				return
			}
		}
	}
}

func (s *server) janitor(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		now := time.Now()
		s.mu.Lock()
		for id, j := range s.jobs {
			j.mu.Lock()
			expired := !j.finished.IsZero() && now.Sub(j.finished) > s.cfg.jobTTL
			dir := j.dir
			j.mu.Unlock()
			if expired {
				delete(s.jobs, id)
				_ = os.RemoveAll(dir)
			}
		}
		s.mu.Unlock()
	}
}

func (s *server) cancelAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, j := range s.jobs {
		j.mu.Lock()
		if j.cancel != nil {
			j.cancel()
		}
		j.mu.Unlock()
	}
}
