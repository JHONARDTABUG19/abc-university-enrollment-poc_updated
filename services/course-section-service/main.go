package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	_ "github.com/lib/pq"
)

type Section struct {
	SectionID     string `json:"sectionId"`
	CourseCode    string `json:"courseCode"`
	Title         string `json:"title"`
	Schedule      string `json:"schedule"`
	Room          string `json:"room"`
	Instructor    string `json:"instructor"`
	Capacity      int    `json:"capacity"`
	EnrolledCount int    `json:"enrolledCount"`
	Status        string `json:"status"`
}

var db *sql.DB

func initDB() {
	var err error
	dsn := os.Getenv("DATABASE_URL")
	connected := false
	for i := 0; i < 15; i++ {
		db, err = sql.Open("postgres", dsn)
		if err == nil {
			err = db.Ping()
		}
		if err == nil {
			connected = true
			break
		}
		if db != nil {
			_ = db.Close()
		}
		time.Sleep(2 * time.Second)
	}
	if !connected {
		log.Fatalf("Database connection failed: %v", err)
	}
	// Cap connections so a traffic surge queues instead of exhausting Postgres (TC-02).
	db.SetMaxOpenConns(20)
	db.SetMaxIdleConns(20)
	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS sections (
			section_id VARCHAR(32) PRIMARY KEY,
			course_code VARCHAR(32) NOT NULL,
			title VARCHAR(128) NOT NULL,
			schedule VARCHAR(64) NOT NULL,
			room VARCHAR(32) NOT NULL,
			instructor VARCHAR(64) NOT NULL,
			capacity INT NOT NULL,
			enrolled_count INT NOT NULL,
			status VARCHAR(16) NOT NULL
		);
		INSERT INTO sections (section_id, course_code, title, schedule, room, instructor, capacity, enrolled_count, status)
		VALUES
			('SEC-101', 'INTE 301', 'Systems Integration and Architecture 1', 'SAT 08:00-11:00', 'LAB-301', 'Prof. R. Escober', 40, 10, 'OPEN'),
			('SEC-102', 'INTE 302', 'Enterprise Architecture Lab', 'SAT 13:00-16:00', 'LAB-302', 'Prof. R. Escober', 1, 1, 'FULL')
		ON CONFLICT (section_id) DO NOTHING;
		CREATE TABLE IF NOT EXISTS reservations (
			reservation_id VARCHAR(64) PRIMARY KEY,
			status VARCHAR(16) NOT NULL
		);
	`)
	if err != nil {
		log.Fatalf("DB init error: %v", err)
	}
}

func parseJWT(tokenString, secret string) (map[string]interface{}, bool) {
	parts := strings.Split(tokenString, ".")
	if len(parts) != 3 {
		return nil, false
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, false
	}
	header := map[string]interface{}{}
	if json.Unmarshal(headerBytes, &header) != nil || header["alg"] != "HS256" {
		return nil, false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(parts[0] + "." + parts[1]))
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !hmac.Equal(signature, mac.Sum(nil)) {
		return nil, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, false
	}
	claims := map[string]interface{}{}
	if json.Unmarshal(payload, &claims) != nil {
		return nil, false
	}
	if exp, ok := claims["exp"].(float64); ok && time.Now().Unix() >= int64(exp) {
		return nil, false
	}
	return claims, true
}

func validJWT(tokenString, secret string) bool {
	_, ok := parseJWT(tokenString, secret)
	return ok
}

func requireJWT(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get("Authorization")
		if !strings.HasPrefix(header, "Bearer ") {
			http.Error(w, `{"error":"UNAUTHORIZED"}`, http.StatusUnauthorized)
			return
		}
		secret := os.Getenv("JWT_SECRET")
		if secret == "" {
			http.Error(w, `{"error":"SERVER_CONFIGURATION_ERROR"}`, 500)
			return
		}
		if !validJWT(strings.TrimPrefix(header, "Bearer "), secret) {
			http.Error(w, `{"error":"UNAUTHORIZED"}`, http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func requireServiceToken(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		expected := os.Getenv("SERVICE_TOKEN")
		if expected == "" || r.Header.Get("X-Service-Token") != expected {
			http.Error(w, `{"error":"FORBIDDEN"}`, http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

func healthHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"status": "UP", "service": "course-section-service"})
}

func listSectionsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	rows, err := db.Query("SELECT section_id, course_code, title, schedule, room, instructor, capacity, enrolled_count, status FROM sections ORDER BY section_id")
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	defer rows.Close()
	var list []Section
	for rows.Next() {
		var s Section
		rows.Scan(&s.SectionID, &s.CourseCode, &s.Title, &s.Schedule, &s.Room, &s.Instructor, &s.Capacity, &s.EnrolledCount, &s.Status)
		list = append(list, s)
	}
	json.NewEncoder(w).Encode(map[string]interface{}{"sections": list})
}

func availabilityCheckHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	var req struct {
		SectionIDs []string `json:"sectionIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(400)
		return
	}
	type Result struct {
		SectionID string `json:"sectionId"`
		Available bool   `json:"available"`
		Reason    string `json:"reason,omitempty"`
	}
	var results []Result
	for _, id := range req.SectionIDs {
		var capVal, enrolled int
		err := db.QueryRow("SELECT capacity, enrolled_count FROM sections WHERE section_id = $1", id).Scan(&capVal, &enrolled)
		if err != nil {
			results = append(results, Result{SectionID: id, Available: false, Reason: "SECTION_NOT_FOUND"})
		} else if enrolled >= capVal {
			results = append(results, Result{SectionID: id, Available: false, Reason: "SECTION_FULL"})
		} else {
			results = append(results, Result{SectionID: id, Available: true})
		}
	}
	json.NewEncoder(w).Encode(map[string]interface{}{"results": results})
}

// Atomic slot reservation preventing overbooking (ADD Section 10.2)
func reserveSectionsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	var req struct {
		SectionIDs []string `json:"sectionIds"`
		ReservationID string `json:"reservationId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(400)
		return
	}
	tx, err := db.Begin()
	if err != nil {
		w.WriteHeader(500)
		return
	}
	if len(req.SectionIDs) == 0 || hasDuplicates(req.SectionIDs) {
		tx.Rollback()
		http.Error(w, `{"error":"INVALID_SECTION_IDS"}`, http.StatusBadRequest)
		return
	}
	// Claim the reservation ID first. If it already exists (retried, or released
	// before this request arrived), do not take a seat.
	if req.ReservationID != "" {
		claim, err := tx.Exec("INSERT INTO reservations (reservation_id, status) VALUES ($1, 'RESERVED') ON CONFLICT DO NOTHING", req.ReservationID)
		if err != nil {
			tx.Rollback()
			http.Error(w, `{"error":"DATABASE_ERROR"}`, 500)
			return
		}
		if n, _ := claim.RowsAffected(); n == 0 {
			tx.Rollback()
			http.Error(w, `{"error":"RESERVATION_ALREADY_PROCESSED"}`, 409)
			return
		}
	}
	for _, id := range req.SectionIDs {
		res, err := tx.Exec("UPDATE sections SET enrolled_count = enrolled_count + 1 WHERE section_id = $1 AND enrolled_count < capacity", id)
		if err != nil {
			tx.Rollback()
			w.WriteHeader(500)
			return
		}
		affected, _ := res.RowsAffected()
		if affected == 0 {
			tx.Rollback()
			w.WriteHeader(409)
			json.NewEncoder(w).Encode(map[string]string{
				"error":     "SECTION_FULL",
				"sectionId": id,
				"message":   "Section has no remaining slots",
			})
			return
		}
	}
	if err := tx.Commit(); err != nil {
		http.Error(w, `{"error":"RESERVATION_COMMIT_FAILED"}`, 500)
		return
	}
	json.NewEncoder(w).Encode(map[string]interface{}{"reserved": true, "sectionIds": req.SectionIDs})
}

// Saga Compensating Action (ADD Section 9.2 H4 & Section 9.4 TC-04)
func releaseSectionsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	var req struct {
		SectionIDs []string `json:"sectionIds"`
		ReservationID string `json:"reservationId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(400)
		return
	}
	if len(req.SectionIDs) == 0 || hasDuplicates(req.SectionIDs) {
		http.Error(w, `{"error":"INVALID_SECTION_IDS"}`, 400)
		return
	}
	tx, err := db.Begin()
	if err != nil {
		http.Error(w, `{"error":"DATABASE_ERROR"}`, 500)
		return
	}
	// Release by reservation ID is safe to repeat. An unknown ID is recorded as
	// RELEASED so a late reserve request cannot take a seat afterwards.
	if req.ReservationID != "" {
		claim, err := tx.Exec("UPDATE reservations SET status = 'RELEASED' WHERE reservation_id = $1 AND status = 'RESERVED'", req.ReservationID)
		if err != nil {
			tx.Rollback()
			http.Error(w, `{"error":"RELEASE_FAILED"}`, 500)
			return
		}
		if n, _ := claim.RowsAffected(); n == 0 {
			if _, err := tx.Exec("INSERT INTO reservations (reservation_id, status) VALUES ($1, 'RELEASED') ON CONFLICT DO NOTHING", req.ReservationID); err != nil || tx.Commit() != nil {
				tx.Rollback()
				http.Error(w, `{"error":"RELEASE_FAILED"}`, 500)
				return
			}
			json.NewEncoder(w).Encode(map[string]interface{}{"released": true, "alreadyReleased": true})
			return
		}
	}
	for _, id := range req.SectionIDs {
		res, execErr := tx.Exec("UPDATE sections SET enrolled_count = GREATEST(enrolled_count - 1, 0) WHERE section_id = $1", id)
		if execErr != nil {
			tx.Rollback()
			http.Error(w, `{"error":"RELEASE_FAILED"}`, 500)
			return
		}
		count, _ := res.RowsAffected()
		if count == 0 {
			tx.Rollback()
			http.Error(w, `{"error":"SECTION_NOT_FOUND"}`, 404)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		http.Error(w, `{"error":"RELEASE_COMMIT_FAILED"}`, 500)
		return
	}
	json.NewEncoder(w).Encode(map[string]interface{}{"released": true, "sectionIds": req.SectionIDs})
}

func hasDuplicates(items []string) bool {
	seen := make(map[string]bool, len(items))
	for _, item := range items {
		if seen[item] {
			return true
		}
		seen[item] = true
	}
	return false
}

func main() {
	initDB()
	http.HandleFunc("/health", healthHandler)
	http.HandleFunc("/api/v1/sections", requireJWT(listSectionsHandler))
	http.HandleFunc("/api/v1/sections/availability-check", requireJWT(availabilityCheckHandler))
	http.HandleFunc("/api/v1/sections/reserve", requireServiceToken(reserveSectionsHandler))
	http.HandleFunc("/api/v1/sections/release", requireServiceToken(releaseSectionsHandler))
	log.Println("Course and Section Management Service listening on 3003")
	log.Fatal(http.ListenAndServe(":3003", nil))
}
