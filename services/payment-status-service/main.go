package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	_ "github.com/lib/pq"
	"github.com/segmentio/kafka-go"
)

// C4 Level 4 Entity: PaymentRecord (ADD Section 6.5 & 8.2)
type PaymentRecord struct {
	PaymentID       string  `json:"paymentId"`
	EnrollmentID    string  `json:"enrollmentId"`
	ReferenceNumber string  `json:"referenceNumber"`
	Amount          float64 `json:"amount"`
	PaymentDate     string  `json:"paymentDate"`
	PaymentStatus   string  `json:"paymentStatus"`
}

var db *sql.DB
var kafkaWriter *kafka.Writer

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
	db.SetMaxOpenConns(20)
	db.SetMaxIdleConns(20)
	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS payment_records (
			payment_id VARCHAR(32) PRIMARY KEY,
			enrollment_id VARCHAR(32) NOT NULL,
			reference_number VARCHAR(64) UNIQUE NOT NULL,
			amount NUMERIC(10,2) NOT NULL,
			payment_date VARCHAR(32) NOT NULL,
			payment_status VARCHAR(32) NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_enrollment ON payment_records(enrollment_id);
		INSERT INTO payment_records (payment_id, enrollment_id, reference_number, amount, payment_date, payment_status)
		VALUES
			('PAY-0001', 'ENR-DEMO01', 'REF-0001', 12500.00, '2026-11-14', 'VERIFIED'),
			('PAY-0002', 'ENR-DEMO02', 'REF-0002', 12500.00, '2026-11-15', 'FOR_REVIEW')
		ON CONFLICT (payment_id) DO NOTHING;
	`)
	if err != nil {
		log.Fatalf("Payment DB init error: %v", err)
	}
}

func createPaymentForEnrollment(enrollmentID string, amount float64) error {
	if enrollmentID == "" {
		return fmt.Errorf("missing enrollmentId")
	}
	if amount <= 0 {
		amount = 12500.00
	}
	// One payment row per enrollment. Kafka redelivery is safe because enrollment_id is unique.
	paymentID := "PAY-" + strings.TrimPrefix(enrollmentID, "ENR-")
	reference := "PENDING-" + enrollmentID
	_, err := db.Exec(`
		INSERT INTO payment_records (payment_id, enrollment_id, reference_number, amount, payment_date, payment_status)
		VALUES ($1, $2, $3, $4, '', 'PENDING')
		ON CONFLICT (enrollment_id) DO NOTHING`, paymentID, enrollmentID, reference, amount)
	return err
}

func consumeEnrollmentEvents() {
	broker := os.Getenv("KAFKA_BROKER")
	if broker == "" {
		broker = "redpanda:9092"
	}
	reader := kafka.NewReader(kafka.ReaderConfig{
		Brokers: []string{broker}, Topic: "enrollment.status.changed",
		GroupID: "payment-status-enrollment-consumer", MinBytes: 1, MaxBytes: 10e6,
	})
	for {
		msg, err := reader.FetchMessage(context.Background())
		if err != nil {
			log.Printf("Enrollment event read failed: %v", err)
			time.Sleep(time.Second)
			continue
		}
		var event struct {
			EventType string `json:"eventType"`
			Payload   struct {
				EnrollmentID     string  `json:"enrollmentId"`
				EnrollmentStatus string  `json:"enrollmentStatus"`
				AmountDue        float64 `json:"amountDue"`
			} `json:"payload"`
		}
		if err := json.Unmarshal(msg.Value, &event); err != nil {
			log.Printf("Invalid enrollment event: %v", err)
			if err := reader.CommitMessages(context.Background(), msg); err != nil {
				log.Printf("Kafka commit failed: %v", err)
			}
			continue
		}
		if event.EventType == "enrollment.status.changed" && event.Payload.EnrollmentStatus == "SUBMITTED" {
			// Retry this same message until it is saved. Moving on would let a later commit skip it.
			for {
				err := createPaymentForEnrollment(event.Payload.EnrollmentID, event.Payload.AmountDue)
				if err == nil {
					break
				}
				log.Printf("Payment creation failed for %s; retrying: %v", event.Payload.EnrollmentID, err)
				time.Sleep(time.Second)
			}
			log.Printf("Payment record ensured for enrollment %s", event.Payload.EnrollmentID)
		}
		if err := reader.CommitMessages(context.Background(), msg); err != nil {
			log.Printf("Kafka commit failed: %v", err)
		}
	}
}

func publishPaymentEvent(p PaymentRecord) {
	if kafkaWriter == nil {
		return
	}
	msgBytes, _ := json.Marshal(map[string]interface{}{
		"eventId":    fmt.Sprintf("EVT-%d", time.Now().UnixNano()),
		"eventType":  "payment.status.updated",
		"occurredAt": time.Now().UTC().Format(time.RFC3339Nano),
		"payload": map[string]interface{}{
			"paymentId":     p.PaymentID,
			"enrollmentId":  p.EnrollmentID,
			"paymentStatus": p.PaymentStatus,
			"updatedAt":     time.Now().UTC().Format(time.RFC3339),
		},
	})
	if err := kafkaWriter.WriteMessages(context.Background(), kafka.Message{
		Key:   []byte(p.PaymentID),
		Value: msgBytes,
	}); err != nil {
		log.Printf("Payment event publish failed for %s: %v", p.PaymentID, err)
	}
}

// PaymentProviderAdapter: Scheduled API polling (ADD Section 6.5 & 6.6)
func pollExternalProvider() int {
	providerURL := os.Getenv("PAYMENT_PROVIDER_URL")
	if providerURL == "" {
		providerURL = "http://toxiproxy:4003"
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(providerURL + "/payments?updatedSince=2026-01-01T00:00:00Z")
	if err != nil {
		log.Printf("Payment polling error: %v", err)
		return 0
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		log.Printf("Payment provider returned HTTP %d", resp.StatusCode)
		return 0
	}
	var data struct {
		Payments []PaymentRecord `json:"payments"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return 0
	}
	updated := 0
	for _, p := range data.Payments {
		// Accept only the provider's supported posting states; the mock POST endpoint always sends FOR_REVIEW.
		if p.PaymentStatus != "FOR_REVIEW" && p.PaymentStatus != "VERIFIED" {
			p.PaymentStatus = "FOR_REVIEW"
		}
		result, err := db.Exec(`
			INSERT INTO payment_records (payment_id, enrollment_id, reference_number, amount, payment_date, payment_status)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (enrollment_id) DO UPDATE SET
			 reference_number = EXCLUDED.reference_number,
			 amount = EXCLUDED.amount,
			 payment_date = EXCLUDED.payment_date,
			 payment_status = CASE WHEN payment_records.payment_status IN ('VERIFIED','REJECTED') THEN payment_records.payment_status ELSE 'FOR_REVIEW' END
			WHERE (payment_records.reference_number, payment_records.amount, payment_records.payment_date)
			  IS DISTINCT FROM (EXCLUDED.reference_number, EXCLUDED.amount, EXCLUDED.payment_date)`,
			p.PaymentID, p.EnrollmentID, p.ReferenceNumber, p.Amount, p.PaymentDate, p.PaymentStatus)
		if err != nil {
			log.Printf("Payment import failed for %s: %v", p.EnrollmentID, err)
			continue
		}
		// Publish only when the row actually changed, not on every poll.
		if n, _ := result.RowsAffected(); n > 0 {
			updated++
			var current PaymentRecord
			if scanErr := db.QueryRow(`SELECT payment_id, enrollment_id, reference_number, amount, payment_date, payment_status FROM payment_records WHERE enrollment_id = $1`, p.EnrollmentID).
				Scan(&current.PaymentID, &current.EnrollmentID, &current.ReferenceNumber, &current.Amount, &current.PaymentDate, &current.PaymentStatus); scanErr == nil {
				publishPaymentEvent(current)
			}
		}
	}
	return updated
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

func requirePaymentAccess(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		serviceToken := os.Getenv("SERVICE_TOKEN")
		if serviceToken != "" && r.Header.Get("X-Service-Token") == serviceToken {
			next(w, r)
			return
		}
		header := r.Header.Get("Authorization")
		if !strings.HasPrefix(header, "Bearer ") {
			http.Error(w, `{"error":"UNAUTHORIZED"}`, 401)
			return
		}
		secret := os.Getenv("JWT_SECRET")
		if secret == "" {
			http.Error(w, `{"error":"SERVER_CONFIGURATION_ERROR"}`, 500)
			return
		}
		claims, valid := parseJWT(strings.TrimPrefix(header, "Bearer "), secret)
		if !valid {
			http.Error(w, `{"error":"UNAUTHORIZED"}`, 401)
			return
		}
		role, _ := claims["role"].(string)
		if role != "Accounting Staff" && role != "IT Administrator" {
			http.Error(w, `{"error":"FORBIDDEN"}`, 403)
			return
		}
		next(w, r)
	}
}

func healthHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"status": "UP", "service": "payment-status-service"})
}

func paymentsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	enrollmentID := r.URL.Query().Get("enrollmentId")
	statusFilter := r.URL.Query().Get("status")

	if enrollmentID != "" {
		var p PaymentRecord
		err := db.QueryRow("SELECT payment_id, enrollment_id, reference_number, amount, payment_date, payment_status FROM payment_records WHERE enrollment_id = $1", enrollmentID).
			Scan(&p.PaymentID, &p.EnrollmentID, &p.ReferenceNumber, &p.Amount, &p.PaymentDate, &p.PaymentStatus)
		if err == sql.ErrNoRows {
			// Return pending record if payment not yet posted
			json.NewEncoder(w).Encode(PaymentRecord{
				PaymentID:     "PAY-PENDING",
				EnrollmentID:  enrollmentID,
				PaymentStatus: "PENDING",
			})
			return
		}
		if err != nil {
			http.Error(w, `{"error":"PAYMENT_LOOKUP_FAILED"}`, http.StatusInternalServerError)
			return
		}
		json.NewEncoder(w).Encode(p)
		return
	}

	query := "SELECT payment_id, enrollment_id, reference_number, amount, payment_date, payment_status FROM payment_records"
	var rows *sql.Rows
	var err error
	if statusFilter != "" {
		rows, err = db.Query(query+" WHERE payment_status = $1", statusFilter)
	} else {
		rows, err = db.Query(query)
	}
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer rows.Close()
	var list []PaymentRecord
	for rows.Next() {
		var p PaymentRecord
		rows.Scan(&p.PaymentID, &p.EnrollmentID, &p.ReferenceNumber, &p.Amount, &p.PaymentDate, &p.PaymentStatus)
		list = append(list, p)
	}
	json.NewEncoder(w).Encode(map[string]interface{}{"payments": list})
}

func reviewPaymentHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) < 4 {
		w.WriteHeader(400)
		return
	}
	paymentID := parts[3]
	var body struct {
		PaymentStatus string `json:"paymentStatus"`
		Remarks       string `json:"remarks"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, `{"error":"INVALID_REQUEST_BODY"}`, http.StatusBadRequest)
		return
	}
	if body.PaymentStatus != "VERIFIED" && body.PaymentStatus != "REJECTED" {
		http.Error(w, `{"error":"INVALID_PAYMENT_STATUS"}`, http.StatusBadRequest)
		return
	}
	// Only an externally posted item awaiting review can be decided by Accounting.
	result, err := db.Exec("UPDATE payment_records SET payment_status = $1 WHERE payment_id = $2 AND payment_status = 'FOR_REVIEW'", body.PaymentStatus, paymentID)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	rowsAffected, _ := result.RowsAffected()
	if rowsAffected == 0 {
		var exists bool
		_ = db.QueryRow("SELECT EXISTS(SELECT 1 FROM payment_records WHERE payment_id = $1)", paymentID).Scan(&exists)
		if exists {
			http.Error(w, `{"error":"PAYMENT_NOT_REVIEWABLE","message":"Only FOR_REVIEW payments can be verified or rejected"}`, http.StatusConflict)
		} else {
			http.Error(w, `{"error":"PAYMENT_NOT_FOUND"}`, http.StatusNotFound)
		}
		return
	}
	var updated PaymentRecord
	if err := db.QueryRow(`SELECT payment_id, enrollment_id, reference_number, amount, payment_date, payment_status FROM payment_records WHERE payment_id = $1`, paymentID).
		Scan(&updated.PaymentID, &updated.EnrollmentID, &updated.ReferenceNumber, &updated.Amount, &updated.PaymentDate, &updated.PaymentStatus); err == nil {
		publishPaymentEvent(updated)
	}
	json.NewEncoder(w).Encode(map[string]string{"paymentId": paymentID, "paymentStatus": body.PaymentStatus, "remarks": body.Remarks})
}

func triggerPollHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	count := pollExternalProvider()
	json.NewEncoder(w).Encode(map[string]interface{}{"polledRecords": count})
}

// AccountingReconciliationAdapter: SFTP/CSV-Excel Export & Import (ADD Section 6.6)
func exportReconciliationHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/csv")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=payments_export_%s.csv", time.Now().Format("20060102")))
	writer := csv.NewWriter(w)
	writer.Write([]string{"PaymentID", "EnrollmentID", "Amount", "PaymentDate", "PaymentStatus", "ReferenceNumber"})
	rows, _ := db.Query("SELECT payment_id, enrollment_id, amount, payment_date, payment_status, reference_number FROM payment_records")
	if rows != nil {
		defer rows.Close()
		for rows.Next() {
			var id, enr, dt, st, ref string
			var amt float64
			rows.Scan(&id, &enr, &amt, &dt, &st, &ref)
			writer.Write([]string{id, enr, fmt.Sprintf("%.2f", amt), dt, st, ref})
		}
	}
	writer.Flush()
}

func main() {
	initDB()
	broker := os.Getenv("KAFKA_BROKER")
	if broker == "" {
		broker = "redpanda:9092"
	}
	kafkaWriter = &kafka.Writer{
		Addr:     kafka.TCP(broker),
		Topic:    "payment.status.updated",
		Balancer: &kafka.LeastBytes{},
		// The library default is 1s, which delays every single-message publish (TC-01).
		BatchTimeout: 5 * time.Millisecond,
	}
	go consumeEnrollmentEvents()

	// Background Scheduled Polling Ticker (every 30s)
	go func() {
		for {
			time.Sleep(30 * time.Second)
			pollExternalProvider()
		}
	}()

	http.HandleFunc("/health", healthHandler)
	http.HandleFunc("/api/v1/payments", requirePaymentAccess(paymentsHandler))
	http.HandleFunc("/api/v1/payments/poll", requirePaymentAccess(triggerPollHandler))
	http.HandleFunc("/api/v1/payments/export", requirePaymentAccess(exportReconciliationHandler))
	http.HandleFunc("/api/v1/payments/", requirePaymentAccess(reviewPaymentHandler))

	log.Println("Payment Status Service listening on 3005")
	log.Fatal(http.ListenAndServe(":3005", nil))
}
