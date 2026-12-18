// omni-dl runs yt-dlp for the Omni downloader page.
//
// It is never exposed directly: Cloudflare Worker -> Workers VPC -> tunnel ->
// 127.0.0.1:8787 (a systemd socket) -> this process. Every request must carry
// the gateway key the Worker adds, and the Worker passes the visitor's IP in
// X-Client-IP for the per-visitor limits.
package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

type config struct {
	ytDlp, ffmpeg, deno   string
	workDir, gatewayKey   string
	maxJobs, maxJobsPerIP int
	maxExtracts           int
	maxFileBytes          int64
	minFreeBytes          uint64
	jobTTL, jobTimeout    time.Duration
	maxDurationSeconds    int
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil && n > 0 {
		return n
	}
	return fallback
}

func loadConfig() config {
	return config{
		ytDlp:              envOr("OMNI_YTDLP", "yt-dlp"),
		ffmpeg:             envOr("OMNI_FFMPEG", "ffmpeg"),
		deno:               os.Getenv("OMNI_DENO"),
		workDir:            envOr("OMNI_WORKDIR", "/var/cache/omni-dl"),
		gatewayKey:         os.Getenv("OMNI_GATEWAY_KEY"),
		maxJobs:            envInt("OMNI_MAX_JOBS", 2),
		maxJobsPerIP:       envInt("OMNI_MAX_JOBS_PER_IP", 1),
		maxExtracts:        envInt("OMNI_MAX_EXTRACTS", 3),
		maxFileBytes:       int64(envInt("OMNI_MAX_FILE_MB", 4096)) << 20,
		minFreeBytes:       uint64(envInt("OMNI_MIN_FREE_GB", 25)) << 30,
		jobTTL:             time.Duration(envInt("OMNI_JOB_TTL_MIN", 30)) * time.Minute,
		jobTimeout:         time.Duration(envInt("OMNI_JOB_TIMEOUT_MIN", 45)) * time.Minute,
		maxDurationSeconds: envInt("OMNI_MAX_DURATION_MIN", 360) * 60,
	}
}

// listener prefers a socket handed over by systemd (omni-dl.socket), so the
// listening socket lives in the socket unit's cgroup and the service's own
// network deny-list never applies to the connections cloudflared makes to it.
func listener() (net.Listener, error) {
	if os.Getenv("LISTEN_PID") == strconv.Itoa(os.Getpid()) && os.Getenv("LISTEN_FDS") == "1" {
		return net.FileListener(os.NewFile(3, "systemd-socket"))
	}
	return net.Listen("tcp", envOr("OMNI_LISTEN", "127.0.0.1:8787"))
}

func main() {
	cfg := loadConfig()
	if len(cfg.gatewayKey) < 32 {
		log.Fatal("OMNI_GATEWAY_KEY must be set (32+ characters)")
	}
	// Jobs never survive a restart, so anything left on disk is garbage.
	jobsDir := filepath.Join(cfg.workDir, "jobs")
	if err := os.RemoveAll(jobsDir); err != nil {
		log.Fatalf("clearing %s: %v", jobsDir, err)
	}
	if err := os.MkdirAll(jobsDir, 0o750); err != nil {
		log.Fatalf("creating %s: %v", jobsDir, err)
	}

	srv := newServer(cfg, jobsDir)
	ln, err := listener()
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	httpSrv := &http.Server{
		Handler:           srv.routes(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go srv.janitor(ctx)
	go func() {
		<-ctx.Done()
		srv.cancelAll()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutdown)
	}()

	log.Printf("omni-dl listening on %s (yt-dlp %s, max %d jobs)", ln.Addr(), srv.ytDlpVersion(), cfg.maxJobs)
	if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("POST /extract", s.handleExtract)
	mux.HandleFunc("POST /jobs", s.handleCreateJob)
	mux.HandleFunc("GET /jobs/{id}", s.handleJobStatus)
	mux.HandleFunc("DELETE /jobs/{id}", s.handleCancelJob)
	mux.HandleFunc("GET /jobs/{id}/file", s.handleJobFile)

	key := []byte(s.cfg.gatewayKey)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Omni-Key")), key) != 1 {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func clientIP(r *http.Request) string {
	if ip := r.Header.Get("X-Client-IP"); ip != "" {
		return ip
	}
	return "unknown"
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func freeBytes(dir string) uint64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0
	}
	return st.Bavail * uint64(st.Bsize)
}
