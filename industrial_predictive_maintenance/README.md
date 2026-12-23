# Industrial Machine Predictive Maintenance System

A locally runnable academic full-stack prototype for the project:
**An Explainable AI-Based Predictive Maintenance Framework for Industrial Machine Failure Risk Analysis and Early Warning Detection.**

## Technology
- Frontend: HTML5, CSS3, vanilla JavaScript
- Backend: Python Flask (REST API)
- Database: SQLite (`maintenance.db` is created automatically)
- ML: Scikit-learn Random Forest classifier
- Explanation: model feature importance combined with input deviation (an approximate explanation, not SHAP)

## Run on Windows
1. Install Python 3.10 or newer.
2. Extract this ZIP and open the project folder in VS Code.
3. Open the VS Code terminal in this folder.
4. Create and activate a virtual environment:

   ```powershell
   py -m venv .venv
   .\.venv\Scripts\activate
   ```

5. Install packages:

   ```powershell
   pip install -r requirements.txt
   ```

6. Start the app:

   ```powershell
   python app.py
   ```

7. Open `http://127.0.0.1:5000` in your browser.

The first run creates `maintenance.db` and inserts four sample machines and sample sensor readings.

## Included features
- Dashboard with machine counts, latest risk assessments and open alerts
- Machine registration and deletion
- Failure-risk prediction from temperature, vibration, pressure, RPM and operating hours
- Risk classification (Low / Medium / High)
- Approximate explanation of the leading contributing indicators
- Alert history and resolve action
- Maintenance record creation and history
- SQLite persistence

## Important research limitations
This is a functional demonstration prototype, not a production-certified industrial safety system. Its Random Forest model is trained on **synthetic demonstration data** generated in `app.py`. The predictions are therefore not validated industrial failure probabilities. Before research evaluation or real use:
- Replace synthetic training data with a documented industrial dataset (for example, NASA turbofan degradation or an appropriate UCI predictive-maintenance dataset).
- Define a clear target label and train/test split that avoids leakage.
- Report precision, recall, F1-score, ROC-AUC and confusion matrix.
- Calibrate probabilities and validate thresholds with domain experts.
- For formal local explanations, integrate SHAP or another validated explanation method and describe its limitations.
- Add authentication, authorization, backups, audit logging and deployment security before exposing the app outside localhost.

## Database tables
- `machines`: asset details
- `readings`: sensor readings
- `predictions`: model risk score, risk category and explanation
- `alerts`: warning records and resolution status
- `maintenance`: service history and cost

The database file is generated locally at first startup and is not included in the ZIP.
