from contextlib import contextmanager
from datetime import datetime
import math
import os
import re
import secrets
import sqlite3

from flask import Flask, jsonify, redirect, render_template, request, session, url_for
from werkzeug.security import check_password_hash, generate_password_hash
import numpy as np
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import (
    accuracy_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.model_selection import train_test_split

APP_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_secret_key():
    env_key = os.environ.get("SECRET_KEY")
    if env_key:
        return env_key
    key_file = os.path.join(APP_DIR, ".secret_key")
    if os.path.exists(key_file):
        with open(key_file, "r", encoding="utf-8") as fh:
            key = fh.read().strip()
            if key:
                return key
    key = secrets.token_hex(32)
    try:
        with open(key_file, "w", encoding="utf-8") as fh:
            fh.write(key)
    except OSError:
        pass
    return key


app = Flask(__name__)
app.config.update(
    SECRET_KEY=_load_secret_key(),
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
)
DB = os.path.join(APP_DIR, "maintenance.db")

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
USERNAME_RE = re.compile(r"^[a-zA-Z0-9_.-]{3,32}$")

FEATURES = ["temperature", "vibration", "pressure", "rpm", "operating_hours"]
FEATURE_META = [
    {"key": "temperature",     "label": "Temperature",     "unit": "°C",   "min": 0.0, "max": 300.0,    "typical": [25, 140]},
    {"key": "vibration",       "label": "Vibration",       "unit": "mm/s", "min": 0.0, "max": 100.0,    "typical": [0.1, 15]},
    {"key": "pressure",        "label": "Pressure",        "unit": "bar",  "min": 0.0, "max": 50.0,     "typical": [1, 10]},
    {"key": "rpm",             "label": "RPM",             "unit": "RPM",  "min": 0.0, "max": 10000.0,  "typical": [500, 2600]},
    {"key": "operating_hours", "label": "Operating hours", "unit": "hrs",  "min": 0.0, "max": 100000.0, "typical": [50, 12000]},
]
FEATURE_BOUNDS = {f["key"]: (f["min"], f["max"]) for f in FEATURE_META}
FEATURE_LABELS = [f["label"] for f in FEATURE_META]

VALID_MACHINE_STATUSES = {"Running", "Maintenance"}
VALID_ALERT_STATUSES = {"Open", "Resolved"}
VALID_RISK_LEVELS = {"Low", "Medium", "High"}


# ==================== DATABASE ====================
def get_db():
    con = sqlite3.connect(DB, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    con.execute("PRAGMA busy_timeout = 5000")
    return con


@contextmanager
def db_session():
    con = get_db()
    try:
        yield con
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()


# ==================== ML MODEL ====================
def train_demo_model():
    """Train a demonstration Random Forest model on synthetic data.

    Replace with a validated industrial dataset before making real maintenance
    decisions. Holdout metrics are computed on the synthetic split only.
    """
    rng = np.random.default_rng(42)
    n = 3500
    X = np.column_stack([
        rng.normal(70, 18, n).clip(25, 140),        # temperature C
        rng.normal(4.0, 2.2, n).clip(0.1, 15),      # vibration mm/s
        rng.normal(5.0, 1.4, n).clip(1, 10),        # pressure bar
        rng.normal(1500, 260, n).clip(500, 2600),   # RPM
        rng.uniform(50, 12000, n),                  # operating hours
    ])
    score = (
        (X[:, 0] - 75) / 35
        + (X[:, 1] - 4) / 3
        + (5 - X[:, 2]) / 3
        + np.maximum(X[:, 4] - 7000, 0) / 5000
        + np.abs(X[:, 3] - 1500) / 1000
    )
    prob = 1 / (1 + np.exp(-(score - 1.1)))
    y = (rng.random(n) < prob).astype(int)

    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=42, stratify=y
    )

    model = RandomForestClassifier(
        n_estimators=140,
        max_depth=8,
        random_state=42,
        class_weight="balanced",
    )
    model.fit(X_train, y_train)

    y_pred = model.predict(X_test)
    classes = list(model.classes_)
    pos_idx = classes.index(1) if 1 in classes else 0
    y_prob = model.predict_proba(X_test)[:, pos_idx]

    metrics = {
        "dataset": "Synthetic demonstration data (3,500 samples, 80/20 stratified split)",
        "test_samples": int(len(y_test)),
        "accuracy": round(float(accuracy_score(y_test, y_pred)), 4),
        "precision": round(float(precision_score(y_test, y_pred, zero_division=0)), 4),
        "recall": round(float(recall_score(y_test, y_pred, zero_division=0)), 4),
        "f1_score": round(float(f1_score(y_test, y_pred, zero_division=0)), 4),
        "roc_auc": round(float(roc_auc_score(y_test, y_prob)), 4),
        "confusion_matrix": confusion_matrix(y_test, y_pred, labels=[0, 1]).tolist(),
    }

    mean = X_train.mean(axis=0)
    std = np.where(X_train.std(axis=0) == 0, 1.0, X_train.std(axis=0))
    return model, mean, std, pos_idx, metrics


MODEL, FEATURE_MEAN, FEATURE_STD, POS_CLASS_INDEX, MODEL_METRICS = train_demo_model()


# ==================== VALIDATION & FORMATTING HELPERS ====================
def now_iso():
    return datetime.now().isoformat(timespec="seconds")


def format_metric(val):
    """Format sensor numbers cleanly without scientific notation."""
    num = float(val)
    if num.is_integer():
        return f"{int(num):,}"
    return f"{num:,.2f}".rstrip("0").rstrip(".")


def get_json_body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return None, (jsonify({"error": "Request body must be a valid JSON object."}), 400)
    return data, None


def clean_text(value, field_name, max_len=100, required=True):
    if value is None:
        if required:
            return None, f"{field_name} is required."
        return "", None
    if not isinstance(value, str):
        return None, f"{field_name} must be a text value."
    text = value.strip()
    if required and not text:
        return None, f"{field_name} cannot be blank."
    if len(text) > max_len:
        return None, f"{field_name} must be {max_len} characters or fewer."
    return text, None


def parse_int_id(value, field_name="machine_id"):
    if isinstance(value, bool) or value is None:
        return None, f"{field_name} must be a valid positive integer."
    if isinstance(value, float):
        if not value.is_integer():
            return None, f"{field_name} must be a valid positive integer."
        value = int(value)
    elif isinstance(value, str):
        stripped = value.strip()
        if not stripped.isdigit():
            return None, f"{field_name} must be a valid positive integer."
        value = int(stripped)
    elif not isinstance(value, int):
        return None, f"{field_name} must be a valid positive integer."
    if value <= 0:
        return None, f"{field_name} must be a positive integer."
    return value, None


def parse_number(value, field_name, min_val=0.0, max_val=None):
    if isinstance(value, bool) or value is None or value == "":
        return None, f"{field_name} must be a valid number."
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None, f"{field_name} must be a valid number."
    if not math.isfinite(num):
        return None, f"{field_name} must be a finite number."
    if min_val is not None and num < min_val:
        return None, f"{field_name} cannot be less than {min_val:g}."
    if max_val is not None and num > max_val:
        return None, f"{field_name} cannot exceed {max_val:g}."
    return num, None


def parse_iso_date(value, field_name="service_date"):
    text, err = clean_text(value, field_name, max_len=10, required=True)
    if err:
        return None, err
    try:
        datetime.strptime(text, "%Y-%m-%d")
    except ValueError:
        return None, f"{field_name} must use YYYY-MM-DD format."
    return text, None


def parse_limit(default=20, max_limit=200):
    raw = request.args.get("limit")
    if raw is None or raw == "":
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(1, min(val, max_limit))


# ==================== PREDICTION & EXPLAINABILITY ====================
def explain(values):
    """Transparent approximate contribution indicators based on model feature
    importances and distance from the training-data average (not SHAP values).
    """
    importances = MODEL.feature_importances_
    arr = np.asarray(values, dtype=np.float64)
    deviations = np.abs((arr - FEATURE_MEAN) / FEATURE_STD)
    contributions = importances * deviations
    total = float(contributions.sum()) or 1.0
    parts = [
        {
            "name": FEATURE_LABELS[i],
            "key": FEATURES[i],
            "unit": FEATURE_META[i]["unit"],
            "share": round(float(contributions[i] / total) * 100, 1),
            "value": float(values[i]),
        }
        for i in range(len(FEATURES))
    ]
    parts.sort(key=lambda x: x["share"], reverse=True)
    return parts


def save_prediction(con, machine_id, values, create_alert=False):
    sample = np.asarray([values], dtype=np.float64)
    probability = float(MODEL.predict_proba(sample)[0][POS_CLASS_INDEX])
    risk = round(probability * 100, 1)
    level = "High" if risk >= 70 else ("Medium" if risk >= 40 else "Low")
    factors = explain(values)
    top_factors = factors[:3]
    explanation = "; ".join(
        f"{f['name']} ({format_metric(f['value'])} {f['unit']}) is a contributing factor"
        for f in top_factors
    )
    ts = now_iso()
    cur = con.execute(
        """INSERT INTO predictions(machine_id, risk_score, risk_level, explanation, predicted_at)
           VALUES (?, ?, ?, ?, ?)""",
        (machine_id, risk, level, explanation, ts),
    )
    prediction_id = cur.lastrowid

    alert_created = False
    if create_alert and level in ("High", "Medium"):
        con.execute(
            """INSERT INTO alerts(machine_id, risk_level, message, status, created_at)
               VALUES (?, ?, ?, 'Open', ?)""",
            (
                machine_id,
                level,
                f"{level} predicted failure risk ({risk}%). Review machine condition.",
                ts,
            ),
        )
        alert_created = True

    return {
        "prediction_id": prediction_id,
        "machine_id": machine_id,
        "risk_score": risk,
        "risk_level": level,
        "explanation": explanation,
        "predicted_at": ts,
        "alert_created": alert_created,
        "factors": factors,
    }


# ==================== DATABASE INIT & SEEDING ====================
def init_db():
    with db_session() as con:
        con.executescript(
            """
            CREATE TABLE IF NOT EXISTS machines (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              machine_type TEXT NOT NULL,
              location TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'Running',
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS readings (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              machine_id INTEGER NOT NULL,
              temperature REAL NOT NULL,
              vibration REAL NOT NULL,
              pressure REAL NOT NULL,
              rpm REAL NOT NULL,
              operating_hours REAL NOT NULL,
              recorded_at TEXT NOT NULL,
              FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS predictions (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              machine_id INTEGER NOT NULL,
              risk_score REAL NOT NULL,
              risk_level TEXT NOT NULL,
              explanation TEXT NOT NULL,
              predicted_at TEXT NOT NULL,
              FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS alerts (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              machine_id INTEGER NOT NULL,
              risk_level TEXT NOT NULL,
              message TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'Open',
              created_at TEXT NOT NULL,
              FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS maintenance (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              machine_id INTEGER NOT NULL,
              service_date TEXT NOT NULL,
              description TEXT NOT NULL,
              technician TEXT NOT NULL,
              cost REAL NOT NULL DEFAULT 0,
              FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS users (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              username TEXT NOT NULL UNIQUE,
              email TEXT NOT NULL UNIQUE,
              full_name TEXT NOT NULL,
              role TEXT NOT NULL DEFAULT 'Engineer',
              password_hash TEXT NOT NULL,
              created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_readings_machine ON readings(machine_id);
            CREATE INDEX IF NOT EXISTS idx_predictions_machine ON predictions(machine_id);
            CREATE INDEX IF NOT EXISTS idx_alerts_machine ON alerts(machine_id);
            CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);
            CREATE INDEX IF NOT EXISTS idx_maintenance_machine ON maintenance(machine_id);
            """
        )

        user_count = con.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if user_count == 0:
            con.execute(
                """INSERT INTO users(username, email, full_name, role, password_hash, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    "admin",
                    "admin@maintai.local",
                    "Maintenance Admin",
                    "Administrator",
                    generate_password_hash("admin123"),
                    now_iso(),
                ),
            )

        count = con.execute("SELECT COUNT(*) FROM machines").fetchone()[0]
        if count == 0:
            ts = now_iso()
            today = datetime.now().strftime("%Y-%m-%d")
            demo_machines = [
                ("Compressor A-01", "Air Compressor", "Production Hall A", "Running"),
                ("Pump B-02", "Centrifugal Pump", "Utility Room", "Running"),
                ("Motor C-03", "Electric Motor", "Production Hall B", "Running"),
                ("Conveyor D-04", "Conveyor System", "Assembly Line", "Maintenance"),
            ]
            con.executemany(
                "INSERT INTO machines(name, machine_type, location, status, created_at) VALUES (?, ?, ?, ?, ?)",
                [(a, b, c, d, ts) for a, b, c, d in demo_machines],
            )
            demo_readings = [
                (1, 82, 7.2, 4.1, 1480, 9200),
                (2, 61, 2.1, 5.4, 1450, 3200),
                (3, 74, 4.0, 5.0, 1520, 6100),
                (4, 90, 8.1, 3.8, 1390, 10500),
            ]
            con.executemany(
                """INSERT INTO readings(machine_id, temperature, vibration, pressure, rpm, operating_hours, recorded_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                [(a, b, c, d, e, f, ts) for a, b, c, d, e, f in demo_readings],
            )
            for mid, *vals in demo_readings:
                save_prediction(con, mid, vals, create_alert=True)

            demo_maintenance = [
                (1, today, "Replaced intake air filter and checked discharge valve pressure.", "R. Sharma", 4250.00),
                (2, today, "Routine bearing lubrication and shaft alignment inspection.", "A. Patel", 1800.00),
                (4, today, "Scheduled belt tensioning and drive roller bearing overhaul.", "K. Nair", 9600.00),
            ]
            con.executemany(
                """INSERT INTO maintenance(machine_id, service_date, description, technician, cost)
                   VALUES (?, ?, ?, ?, ?)""",
                demo_maintenance,
            )


# ==================== AUTH & DAMAGE LOCALIZATION HELPERS ====================
def get_current_user():
    uid = session.get("user_id")
    if not uid:
        return None
    with db_session() as con:
        row = con.execute(
            "SELECT id, username, email, full_name, role, created_at FROM users WHERE id=?",
            (uid,),
        ).fetchone()
    if not row:
        session.pop("user_id", None)
        return None
    return dict(row)


def _clamp_pct(val):
    return round(max(0.0, min(100.0, float(val))), 1)


def _level_from_score(score):
    return "High" if score >= 70 else ("Medium" if score >= 40 else "Low")


def _detect_schematic_type(machine_type):
    t = (machine_type or "").lower()
    if "compressor" in t:
        return "compressor"
    if "pump" in t:
        return "pump"
    if "motor" in t:
        return "motor"
    if "conveyor" in t or "belt" in t:
        return "conveyor"
    return "generic"


ZONE_CATALOG = {
    "compressor": {
        "thermal":  ("Compression Chamber & Intercooler", "Overheating, blocked cooling fins, or degraded compressor oil.", "Inspect intercooler fins, verify oil level and cooling fan operation."),
        "bearings": ("Crankshaft Bearings & Mounts", "Bearing wear, rotor misalignment, or loose base mounts.", "Check bearing play, lubricate housing, and tighten mounting bolts."),
        "pressure": ("Discharge Valve & Pressure Seals", "Worn valve plates, leaking gaskets, or pressure drop.", "Leak-test discharge manifold and replace worn valve seals."),
        "rotor":    ("Motor Rotor & Drive Shaft", "Speed hunting, belt slip, or variable-load instability.", "Verify VFD speed setpoint, shaft coupling alignment, and belt tension."),
        "wear":     ("Intake Filter & Piston Rings", "High-hour mechanical fatigue and particulate wear.", "Replace intake air filter and inspect piston rings / cylinder walls."),
    },
    "pump": {
        "thermal":  ("Casing & Thermal Jacket", "Dry-running heat buildup or blocked recirculation line.", "Check suction flow, casing temperature, and bypass cooling line."),
        "bearings": ("Shaft Bearings & Coupling", "Bearing pitting, cavitation shock, or radial imbalance.", "Inspect bearing housing, measure vibration spectrum, and realign coupling."),
        "pressure": ("Impeller & Mechanical Seals", "Cavitation damage, seal leakage, or pressure drop.", "Inspect mechanical seal faces, impeller vanes, and suction strainer."),
        "rotor":    ("Drive Shaft & Motor Hub", "Unstable RPM under varying head pressure or cavitation.", "Confirm drive frequency, check shaft runout, and balance impeller."),
        "wear":     ("Wear Rings & Volute Liner", "Long-runtime erosion and clearance widening.", "Measure impeller wear-ring clearance and replace eroded liner parts."),
    },
    "motor": {
        "thermal":  ("Stator Windings & Cooling Fins", "Insulation thermal stress or blocked rear cooling fan.", "Clean cooling fins, inspect fan cowl, and run thermal/IR winding check."),
        "bearings": ("Drive-End & Non-Drive Bearings", "Fatigued ball bearings, poor grease, or shaft misalignment.", "Check bearing noise, regrease or replace bearings, check laser alignment."),
        "pressure": ("Terminal Box & Cooling Air Duct", "Restricted airflow / differential pressure imbalance.", "Clear intake ducting, inspect enclosure seals and gaskets."),
        "rotor":    ("Rotor Core & Shaft Assembly", "Rotor bar cracking, speed drift, or unbalanced load.", "Verify load torque profile, inspect rotor bars, and check shaft speed."),
        "wear":     ("Brushes, Insulation & Drive Gear", "Cumulative aging and insulation resistance decay.", "Perform megger insulation test and schedule preventive overhaul."),
    },
    "conveyor": {
        "thermal":  ("Drive Motor & Gearbox Housing", "Friction overheating from overloaded belt or low gear oil.", "Check gearbox oil level, belt drag, and motor housing temperature."),
        "bearings": ("Head & Tail Roller Bearings", "Seized idler rollers, misalignment, or frame vibration.", "Inspect idler rollers, replace noisy bearings, and square roller frames."),
        "pressure": ("Belt Tensioner & Pneumatic Brake", "Loss of tensioning pressure or slipping hydraulic cylinder.", "Check pneumatic/hydraulic pressure lines, cylinders, and tensioner."),
        "rotor":    ("Drive Pulley & Gearbox Shaft", "Slipping drive pulley or fluctuating conveyor speed.", "Inspect pulley lagging, gearbox backlash, and VFD speed control."),
        "wear":     ("Conveyor Belt & Wear Strips", "High-hour belt stretching, edge fraying, or splice fatigue.", "Inspect belt splice, guide rails, and slider bed wear strips."),
    },
    "generic": {
        "thermal":  ("Thermal Core & Cooling System", "Overheating or reduced heat dissipation.", "Inspect cooling channels, fans, and thermal sensor calibration."),
        "bearings": ("Bearings & Structural Mounts", "Bearing wear, looseness, or mechanical imbalance.", "Inspect bearing housing, fasteners, and foundation isolation."),
        "pressure": ("Valves, Seals & Piping", "Seal degradation, internal leak, or abnormal pressure.", "Pressure-test seals, valves, and connecting manifolds."),
        "rotor":    ("Drive Shaft & Rotating Assembly", "RPM deviation, coupling wear, or load oscillation.", "Verify shaft alignment, coupling condition, and speed controller."),
        "wear":     ("Primary Wear Components", "Cumulative runtime fatigue and component aging.", "Schedule preventive inspection and replace high-hour consumables."),
    },
}


def compute_damage_zones(machine_type, reading_dict):
    """Transparent rule-based mapping from sensor readings to approximate
    physical fault zones on a machine schematic.
    """
    temp = float(reading_dict["temperature"])
    vib = float(reading_dict["vibration"])
    pres = float(reading_dict["pressure"])
    rpm = float(reading_dict["rpm"])
    hours = float(reading_dict["operating_hours"])

    # Map each sensor smoothly into a 0..100 zone risk score aligned with model ranges
    temp_risk = _clamp_pct((temp - 50.0) / 52.0 * 100.0)
    vib_risk = _clamp_pct((vib - 1.5) / 7.5 * 100.0)
    pres_dev = abs(pres - 5.2)
    pres_risk = _clamp_pct((pres_dev - 0.5) / 2.8 * 100.0)
    rpm_dev = abs(rpm - 1500.0)
    rpm_risk = _clamp_pct((rpm_dev - 100.0) / 650.0 * 100.0)
    wear_risk = _clamp_pct((hours - 2000.0) / 9000.0 * 100.0)

    stype = _detect_schematic_type(machine_type)
    catalog = ZONE_CATALOG[stype]

    raw_zones = [
        ("thermal",  "temperature",     "Temperature",     temp,  "°C",   "25–72 °C",      temp_risk),
        ("bearings", "vibration",       "Vibration",       vib,   "mm/s", "0.1–4.0 mm/s",  vib_risk),
        ("pressure", "pressure",        "Pressure",        pres,  "bar",  "4.0–6.5 bar",   pres_risk),
        ("rotor",    "rpm",             "RPM",             rpm,   "RPM",  "1,250–1,750 RPM", rpm_risk),
        ("wear",     "operating_hours", "Operating hours", hours, "hrs",  "50–5,500 hrs",  wear_risk),
    ]

    zones = []
    for zid, skey, slabel, val, unit, normal_range, score in raw_zones:
        component, failure_mode, action = catalog[zid]
        zones.append({
            "id": zid,
            "component": component,
            "sensor_key": skey,
            "sensor_label": slabel,
            "value": round(val, 2),
            "unit": unit,
            "normal_range": normal_range,
            "risk_score": score,
            "health_score": _clamp_pct(100.0 - score),
            "risk_level": _level_from_score(score),
            "failure_mode": failure_mode,
            "recommended_action": action,
        })

    zones.sort(key=lambda z: z["risk_score"], reverse=True)
    return stype, zones


# ==================== AUTH MIDDLEWARE & ERROR HANDLERS ====================
PUBLIC_PATHS = {
    "/login",
    "/api/health",
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/logout",
}


@app.before_request
def require_authentication():
    path = request.path
    if path.startswith("/static/") or path in PUBLIC_PATHS or path == "/favicon.ico":
        return None
    if session.get("user_id"):
        user = get_current_user()
        if user is not None:
            return None
    if path.startswith("/api/"):
        return jsonify({"error": "Authentication required. Please sign in."}), 401
    return redirect(url_for("login_page"))


def _is_api_request():
    return request.path.startswith("/api/")


@app.errorhandler(404)
def handle_404(err):
    if _is_api_request():
        return jsonify({"error": "Endpoint not found."}), 404
    return err


@app.errorhandler(405)
def handle_405(err):
    if _is_api_request():
        return jsonify({"error": "HTTP method not allowed for this endpoint."}), 405
    return err


@app.errorhandler(500)
def handle_500(err):
    if _is_api_request():
        return jsonify({"error": "An unexpected internal server error occurred."}), 500
    return err


# ==================== ROUTES ====================
@app.route("/login")
def login_page():
    if get_current_user():
        return redirect(url_for("index"))
    return render_template("login.html")


@app.post("/api/auth/login")
def auth_login():
    d, err = get_json_body()
    if err:
        return err
    identifier = (d.get("identifier") or d.get("username") or d.get("email") or "").strip()
    password = d.get("password")
    if not identifier or not isinstance(password, str) or not password:
        return jsonify({"error": "Username/email and password are required."}), 400

    with db_session() as con:
        row = con.execute(
            """SELECT * FROM users
               WHERE LOWER(username)=LOWER(?) OR LOWER(email)=LOWER(?)""",
            (identifier, identifier),
        ).fetchone()

    if not row or not check_password_hash(row["password_hash"], password):
        return jsonify({"error": "Invalid username/email or password."}), 401

    session.clear()
    session["user_id"] = row["id"]
    return jsonify({
        "ok": True,
        "user": {
            "id": row["id"],
            "username": row["username"],
            "email": row["email"],
            "full_name": row["full_name"],
            "role": row["role"],
        },
    })


@app.post("/api/auth/register")
def auth_register():
    d, err = get_json_body()
    if err:
        return err

    full_name, err = clean_text(d.get("full_name"), "Full name", max_len=80)
    if err:
        return jsonify({"error": err}), 400
    username, err = clean_text(d.get("username"), "Username", max_len=32)
    if err:
        return jsonify({"error": err}), 400
    if not USERNAME_RE.match(username):
        return jsonify({"error": "Username must be 3-32 characters (letters, numbers, ., _, -)."}), 400

    email, err = clean_text(d.get("email"), "Email", max_len=120)
    if err:
        return jsonify({"error": err}), 400
    if not EMAIL_RE.match(email):
        return jsonify({"error": "Please enter a valid email address."}), 400

    password = d.get("password")
    if not isinstance(password, str) or len(password) < 6:
        return jsonify({"error": "Password must be at least 6 characters long."}), 400
    if len(password) > 128:
        return jsonify({"error": "Password must be 128 characters or fewer."}), 400

    with db_session() as con:
        exists = con.execute(
            "SELECT id FROM users WHERE LOWER(username)=LOWER(?) OR LOWER(email)=LOWER(?)",
            (username, email),
        ).fetchone()
        if exists:
            return jsonify({"error": "An account with that username or email already exists."}), 409

        cur = con.execute(
            """INSERT INTO users(username, email, full_name, role, password_hash, created_at)
               VALUES (?, ?, ?, 'Engineer', ?, ?)""",
            (username, email.lower(), full_name, generate_password_hash(password), now_iso()),
        )
        uid = cur.lastrowid

    session.clear()
    session["user_id"] = uid
    return jsonify({
        "ok": True,
        "user": {
            "id": uid,
            "username": username,
            "email": email.lower(),
            "full_name": full_name,
            "role": "Engineer",
        },
    }), 201


@app.post("/api/auth/logout")
def auth_logout():
    session.clear()
    return jsonify({"ok": True})


@app.get("/api/auth/me")
def auth_me():
    user = get_current_user()
    if not user:
        return jsonify({"error": "Authentication required."}), 401
    return jsonify(user)


@app.route("/")
def index():
    return render_template("index.html", user=get_current_user())


@app.get("/api/health")
def health():
    with db_session() as con:
        machines = con.execute("SELECT COUNT(*) FROM machines").fetchone()[0]
    return jsonify({
        "status": "ok",
        "database": "connected",
        "machines": machines,
        "model_ready": MODEL is not None,
        "timestamp": now_iso(),
    })


@app.get("/api/model-info")
def model_info():
    importances = [
        {
            "key": FEATURES[i],
            "label": FEATURE_LABELS[i],
            "unit": FEATURE_META[i]["unit"],
            "typical": FEATURE_META[i]["typical"],
            "importance": round(float(MODEL.feature_importances_[i]) * 100, 1),
        }
        for i in range(len(FEATURES))
    ]
    importances.sort(key=lambda x: x["importance"], reverse=True)
    return jsonify({
        "algorithm": "RandomForestClassifier",
        "parameters": {"n_estimators": 140, "max_depth": 8, "class_weight": "balanced"},
        "risk_thresholds": {"low": "< 40%", "medium": "40% - 69.9%", "high": ">= 70%"},
        "features": importances,
        "metrics": MODEL_METRICS,
        "disclaimer": (
            "Demonstration model trained on synthetic data. Replace with a validated "
            "industrial dataset and SHAP/formal explanations before operational use."
        ),
    })


@app.get("/api/summary")
def summary():
    with db_session() as con:
        machine_rows = con.execute("SELECT status FROM machines").fetchall()
        machines_total = len(machine_rows)
        running_machines = sum(1 for r in machine_rows if r["status"] == "Running")
        maintenance_machines = machines_total - running_machines

        open_alerts = con.execute(
            "SELECT COUNT(*) FROM alerts WHERE status='Open'"
        ).fetchone()[0]
        total_maint_cost = con.execute(
            "SELECT COALESCE(SUM(cost), 0) FROM maintenance"
        ).fetchone()[0]
        latest = con.execute(
            """SELECT p.*, m.name AS machine_name, m.machine_type,
                      m.location, m.status AS machine_status
               FROM predictions p
               JOIN machines m ON m.id = p.machine_id
               WHERE p.id IN (SELECT MAX(id) FROM predictions GROUP BY machine_id)
               ORDER BY p.predicted_at DESC, p.id DESC"""
        ).fetchall()

    high = sum(1 for r in latest if r["risk_level"] == "High")
    medium = sum(1 for r in latest if r["risk_level"] == "Medium")
    low = sum(1 for r in latest if r["risk_level"] == "Low")
    return jsonify({
        "machines": machines_total,
        "running_machines": running_machines,
        "maintenance_machines": maintenance_machines,
        "open_alerts": open_alerts,
        "high_risk": high,
        "medium_risk": medium,
        "low_risk": low,
        "total_maintenance_cost": round(float(total_maint_cost), 2),
        "latest": [dict(r) for r in latest],
    })


@app.route("/api/machines", methods=["GET", "POST"])
def machines():
    if request.method == "POST":
        d, err = get_json_body()
        if err:
            return err

        name, err = clean_text(d.get("name"), "Machine name", max_len=80)
        if err:
            return jsonify({"error": err}), 400
        machine_type, err = clean_text(d.get("machine_type"), "Machine type", max_len=80)
        if err:
            return jsonify({"error": err}), 400
        location, err = clean_text(d.get("location"), "Location", max_len=80)
        if err:
            return jsonify({"error": err}), 400

        status = d.get("status", "Running")
        if status not in VALID_MACHINE_STATUSES:
            return jsonify({"error": "Status must be 'Running' or 'Maintenance'."}), 400

        ts = now_iso()
        with db_session() as con:
            cur = con.execute(
                """INSERT INTO machines(name, machine_type, location, status, created_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (name, machine_type, location, status, ts),
            )
            created = con.execute(
                "SELECT * FROM machines WHERE id=?", (cur.lastrowid,)
            ).fetchone()
        return jsonify(dict(created)), 201

    status_filter = request.args.get("status", "").strip()
    search = request.args.get("q", "").strip().lower()

    clauses = []
    params = []
    if status_filter and status_filter != "All":
        if status_filter not in VALID_MACHINE_STATUSES:
            return jsonify({"error": "Invalid status filter."}), 400
        clauses.append("status = ?")
        params.append(status_filter)
    if search:
        like = f"%{search}%"
        clauses.append("(LOWER(name) LIKE ? OR LOWER(machine_type) LIKE ? OR LOWER(location) LIKE ?)")
        params.extend([like, like, like])

    sql = "SELECT * FROM machines"
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY id DESC"

    with db_session() as con:
        rows = con.execute(sql, params).fetchall()
    return jsonify([dict(r) for r in rows])


@app.route("/api/machines/<int:mid>", methods=["GET", "PATCH", "DELETE"])
def machine_detail(mid):
    if request.method == "GET":
        with db_session() as con:
            row = con.execute("SELECT * FROM machines WHERE id=?", (mid,)).fetchone()
            if not row:
                return jsonify({"error": "Machine not found."}), 404
            latest = con.execute(
                "SELECT * FROM predictions WHERE machine_id=? ORDER BY id DESC LIMIT 1",
                (mid,),
            ).fetchone()
            open_alerts = con.execute(
                "SELECT COUNT(*) FROM alerts WHERE machine_id=? AND status='Open'",
                (mid,),
            ).fetchone()[0]
        result = dict(row)
        result["latest_prediction"] = dict(latest) if latest else None
        result["open_alerts"] = open_alerts
        return jsonify(result)

    if request.method == "PATCH":
        d, err = get_json_body()
        if err:
            return err

        updates = []
        params = []

        if "name" in d:
            val, err = clean_text(d.get("name"), "Machine name", max_len=80)
            if err:
                return jsonify({"error": err}), 400
            updates.append("name = ?")
            params.append(val)

        if "machine_type" in d:
            val, err = clean_text(d.get("machine_type"), "Machine type", max_len=80)
            if err:
                return jsonify({"error": err}), 400
            updates.append("machine_type = ?")
            params.append(val)

        if "location" in d:
            val, err = clean_text(d.get("location"), "Location", max_len=80)
            if err:
                return jsonify({"error": err}), 400
            updates.append("location = ?")
            params.append(val)

        if "status" in d:
            status = d.get("status")
            if status not in VALID_MACHINE_STATUSES:
                return jsonify({"error": "Status must be 'Running' or 'Maintenance'."}), 400
            updates.append("status = ?")
            params.append(status)

        if not updates:
            return jsonify({"error": "Provide at least one field to update."}), 400

        params.append(mid)
        with db_session() as con:
            exists = con.execute("SELECT id FROM machines WHERE id=?", (mid,)).fetchone()
            if not exists:
                return jsonify({"error": "Machine not found."}), 404
            con.execute(f"UPDATE machines SET {', '.join(updates)} WHERE id=?", params)
            updated = con.execute("SELECT * FROM machines WHERE id=?", (mid,)).fetchone()
        return jsonify(dict(updated))

    # DELETE
    with db_session() as con:
        exists = con.execute("SELECT id FROM machines WHERE id=?", (mid,)).fetchone()
        if not exists:
            return jsonify({"error": "Machine not found."}), 404
        # Explicit deletes keep compatibility with older DB files created without ON DELETE CASCADE.
        for table in ("readings", "predictions", "alerts", "maintenance"):
            con.execute(f"DELETE FROM {table} WHERE machine_id=?", (mid,))
        con.execute("DELETE FROM machines WHERE id=?", (mid,))
    return jsonify({"ok": True, "id": mid})


@app.post("/api/predict")
def predict():
    d, err = get_json_body()
    if err:
        return err

    mid, err = parse_int_id(d.get("machine_id"), "machine_id")
    if err:
        return jsonify({"error": err}), 400

    vals = []
    for key in FEATURES:
        min_v, max_v = FEATURE_BOUNDS[key]
        label = key.replace("_", " ").capitalize()
        num, err = parse_number(d.get(key), label, min_val=min_v, max_val=max_v)
        if err:
            return jsonify({"error": err}), 400
        vals.append(num)

    with db_session() as con:
        machine = con.execute("SELECT * FROM machines WHERE id=?", (mid,)).fetchone()
        if not machine:
            return jsonify({"error": "Machine not found."}), 404
        ts = now_iso()
        con.execute(
            """INSERT INTO readings(machine_id, temperature, vibration, pressure, rpm, operating_hours, recorded_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (mid, *vals, ts),
        )
        result = save_prediction(con, mid, vals, create_alert=True)
        stype, zones = compute_damage_zones(
            machine["machine_type"],
            dict(zip(FEATURES, vals)),
        )
        result["schematic_type"] = stype
        result["damage_zones"] = zones
    return jsonify(result)


@app.get("/api/fleet-telemetry")
def fleet_telemetry():
    """Return latest sensor readings and risk summary for every machine."""
    with db_session() as con:
        rows = con.execute(
            """SELECT m.id, m.name, m.machine_type, m.location, m.status,
                      r.temperature, r.vibration, r.pressure, r.rpm, r.operating_hours, r.recorded_at,
                      p.risk_score, p.risk_level, p.explanation, p.predicted_at
               FROM machines m
               LEFT JOIN readings r ON r.id = (
                   SELECT MAX(id) FROM readings WHERE machine_id = m.id
               )
               LEFT JOIN predictions p ON p.id = (
                   SELECT MAX(id) FROM predictions WHERE machine_id = m.id
               )
               ORDER BY COALESCE(p.risk_score, -1) DESC, m.id ASC"""
        ).fetchall()
    result = []
    for r in rows:
        item = dict(r)
        item["schematic_type"] = _detect_schematic_type(item["machine_type"])
        result.append(item)
    return jsonify(result)


@app.get("/api/damage-map/<int:mid>")
def damage_map(mid):
    with db_session() as con:
        machine = con.execute("SELECT * FROM machines WHERE id=?", (mid,)).fetchone()
        if not machine:
            return jsonify({"error": "Machine not found."}), 404
        reading = con.execute(
            "SELECT * FROM readings WHERE machine_id=? ORDER BY id DESC LIMIT 1",
            (mid,),
        ).fetchone()
        prediction = con.execute(
            "SELECT * FROM predictions WHERE machine_id=? ORDER BY id DESC LIMIT 1",
            (mid,),
        ).fetchone()

    stype = _detect_schematic_type(machine["machine_type"])
    if not reading:
        return jsonify({
            "machine": dict(machine),
            "has_reading": False,
            "reading": None,
            "prediction": dict(prediction) if prediction else None,
            "schematic_type": stype,
            "overall_risk": None,
            "overall_level": "Low",
            "primary_zone": None,
            "zones": [],
            "disclaimer": (
                "Approximate rule-based sensor-to-component mapping for visualization, "
                "not a computer-vision or causal hardware diagnosis."
            ),
        })

    reading_dict = dict(reading)
    stype, zones = compute_damage_zones(machine["machine_type"], reading_dict)
    overall_risk = prediction["risk_score"] if prediction else zones[0]["risk_score"]
    overall_level = prediction["risk_level"] if prediction else zones[0]["risk_level"]

    return jsonify({
        "machine": dict(machine),
        "has_reading": True,
        "reading": reading_dict,
        "prediction": dict(prediction) if prediction else None,
        "schematic_type": stype,
        "overall_risk": overall_risk,
        "overall_level": overall_level,
        "primary_zone": zones[0] if zones else None,
        "zones": zones,
        "disclaimer": (
            "Approximate rule-based sensor-to-component mapping for visualization, "
            "not a computer-vision or causal hardware diagnosis."
        ),
    })


@app.get("/api/readings/<int:mid>")
def readings(mid):
    limit = parse_limit(default=50, max_limit=200)
    with db_session() as con:
        if not con.execute("SELECT id FROM machines WHERE id=?", (mid,)).fetchone():
            return jsonify({"error": "Machine not found."}), 404
        rows = con.execute(
            "SELECT * FROM readings WHERE machine_id=? ORDER BY id DESC LIMIT ?",
            (mid, limit),
        ).fetchall()
    return jsonify([dict(r) for r in rows])


@app.get("/api/alerts")
def alerts():
    status_filter = request.args.get("status", "").strip()
    risk_filter = request.args.get("risk_level", "").strip()

    clauses = []
    params = []
    if status_filter and status_filter != "All":
        if status_filter not in VALID_ALERT_STATUSES:
            return jsonify({"error": "Invalid alert status filter."}), 400
        clauses.append("a.status = ?")
        params.append(status_filter)
    if risk_filter and risk_filter != "All":
        if risk_filter not in VALID_RISK_LEVELS:
            return jsonify({"error": "Invalid risk level filter."}), 400
        clauses.append("a.risk_level = ?")
        params.append(risk_filter)

    sql = """SELECT a.*, m.name AS machine_name
             FROM alerts a
             JOIN machines m ON m.id = a.machine_id"""
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY a.id DESC"

    with db_session() as con:
        rows = con.execute(sql, params).fetchall()
    return jsonify([dict(r) for r in rows])


@app.post("/api/alerts/resolve-all")
def resolve_all_alerts():
    with db_session() as con:
        cur = con.execute("UPDATE alerts SET status='Resolved' WHERE status='Open'")
        resolved = cur.rowcount
    return jsonify({"ok": True, "resolved": resolved})


@app.route("/api/alerts/<int:aid>", methods=["PATCH", "DELETE"])
def alert_detail(aid):
    if request.method == "DELETE":
        with db_session() as con:
            cur = con.execute("DELETE FROM alerts WHERE id=?", (aid,))
            if cur.rowcount == 0:
                return jsonify({"error": "Alert not found."}), 404
        return jsonify({"ok": True, "id": aid})

    # PATCH: allow optional {"status": "Resolved" | "Open"}; default to "Resolved"
    new_status = "Resolved"
    if request.data and request.data.strip():
        d, err = get_json_body()
        if err:
            return err
        new_status = d.get("status", "Resolved")
        if new_status not in VALID_ALERT_STATUSES:
            return jsonify({"error": "Alert status must be 'Open' or 'Resolved'."}), 400

    with db_session() as con:
        cur = con.execute("UPDATE alerts SET status=? WHERE id=?", (new_status, aid))
        if cur.rowcount == 0:
            return jsonify({"error": "Alert not found."}), 404
        updated = con.execute(
            """SELECT a.*, m.name AS machine_name
               FROM alerts a JOIN machines m ON m.id = a.machine_id
               WHERE a.id=?""",
            (aid,),
        ).fetchone()
    return jsonify({"ok": True, "alert": dict(updated)})


@app.route("/api/maintenance", methods=["GET", "POST"])
def maintenance():
    if request.method == "POST":
        d, err = get_json_body()
        if err:
            return err

        mid, err = parse_int_id(d.get("machine_id"), "machine_id")
        if err:
            return jsonify({"error": err}), 400
        service_date, err = parse_iso_date(d.get("service_date"), "Service date")
        if err:
            return jsonify({"error": err}), 400
        description, err = clean_text(d.get("description"), "Description", max_len=1000)
        if err:
            return jsonify({"error": err}), 400
        technician, err = clean_text(d.get("technician"), "Technician", max_len=80)
        if err:
            return jsonify({"error": err}), 400

        raw_cost = d.get("cost", 0)
        cost, err = parse_number(0 if raw_cost in (None, "") else raw_cost, "Cost", min_val=0.0, max_val=1e9)
        if err:
            return jsonify({"error": err}), 400

        with db_session() as con:
            if not con.execute("SELECT id FROM machines WHERE id=?", (mid,)).fetchone():
                return jsonify({"error": "Machine not found."}), 404
            cur = con.execute(
                """INSERT INTO maintenance(machine_id, service_date, description, technician, cost)
                   VALUES (?, ?, ?, ?, ?)""",
                (mid, service_date, description, technician, round(cost, 2)),
            )
            created = con.execute(
                """SELECT x.*, m.name AS machine_name
                   FROM maintenance x JOIN machines m ON m.id = x.machine_id
                   WHERE x.id=?""",
                (cur.lastrowid,),
            ).fetchone()
        return jsonify({"ok": True, "record": dict(created)}), 201

    machine_param = request.args.get("machine_id", "").strip()
    clauses = []
    params = []
    if machine_param and machine_param != "All":
        mid, err = parse_int_id(machine_param, "machine_id")
        if err:
            return jsonify({"error": err}), 400
        clauses.append("x.machine_id = ?")
        params.append(mid)

    sql = """SELECT x.*, m.name AS machine_name
             FROM maintenance x
             JOIN machines m ON m.id = x.machine_id"""
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY x.service_date DESC, x.id DESC"

    with db_session() as con:
        rows = con.execute(sql, params).fetchall()
    return jsonify([dict(r) for r in rows])


@app.route("/api/maintenance/<int:lid>", methods=["PATCH", "DELETE"])
def maintenance_detail(lid):
    if request.method == "DELETE":
        with db_session() as con:
            cur = con.execute("DELETE FROM maintenance WHERE id=?", (lid,))
            if cur.rowcount == 0:
                return jsonify({"error": "Maintenance record not found."}), 404
        return jsonify({"ok": True, "id": lid})

    d, err = get_json_body()
    if err:
        return err

    updates = []
    params = []
    if "service_date" in d:
        val, err = parse_iso_date(d.get("service_date"), "Service date")
        if err:
            return jsonify({"error": err}), 400
        updates.append("service_date = ?")
        params.append(val)
    if "description" in d:
        val, err = clean_text(d.get("description"), "Description", max_len=1000)
        if err:
            return jsonify({"error": err}), 400
        updates.append("description = ?")
        params.append(val)
    if "technician" in d:
        val, err = clean_text(d.get("technician"), "Technician", max_len=80)
        if err:
            return jsonify({"error": err}), 400
        updates.append("technician = ?")
        params.append(val)
    if "cost" in d:
        val, err = parse_number(d.get("cost"), "Cost", min_val=0.0, max_val=1e9)
        if err:
            return jsonify({"error": err}), 400
        updates.append("cost = ?")
        params.append(round(val, 2))

    if not updates:
        return jsonify({"error": "Provide at least one field to update."}), 400

    params.append(lid)
    with db_session() as con:
        exists = con.execute("SELECT id FROM maintenance WHERE id=?", (lid,)).fetchone()
        if not exists:
            return jsonify({"error": "Maintenance record not found."}), 404
        con.execute(f"UPDATE maintenance SET {', '.join(updates)} WHERE id=?", params)
        updated = con.execute(
            """SELECT x.*, m.name AS machine_name
               FROM maintenance x JOIN machines m ON m.id = x.machine_id
               WHERE x.id=?""",
            (lid,),
        ).fetchone()
    return jsonify({"ok": True, "record": dict(updated)})


@app.get("/api/history/<int:mid>")
def history(mid):
    limit = parse_limit(default=20, max_limit=200)
    with db_session() as con:
        if not con.execute("SELECT id FROM machines WHERE id=?", (mid,)).fetchone():
            return jsonify({"error": "Machine not found."}), 404
        rows = con.execute(
            "SELECT * FROM predictions WHERE machine_id=? ORDER BY id DESC LIMIT ?",
            (mid, limit),
        ).fetchall()
    return jsonify([dict(r) for r in rows])


# Initialize DB on import so `flask run` / WSGI servers also work immediately.
init_db()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    debug = os.environ.get("FLASK_DEBUG", "0") == "1"
    app.run(debug=debug, host="127.0.0.1", port=port)
