import re
import joblib
from sklearn.model_selection import train_test_split
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.metrics import classification_report, confusion_matrix

MODEL_PATH = "models/classifier.pkl"

# Loaded on the first predict() call and reused after that, instead of
# reading the pickle from disk on every request.
_pipeline = None


def clean_text(text):# cleaning the text
    text1=text.lower()
    # keep digits and ':' too - "24 hours" and "5:00" are strong urgency signals
    text2=re.sub(r'[^a-z0-9:\s]','',text1)
    text3=re.sub(r'\s+',' ',text2).strip()# collapse repeated whitespace
    return text3

def build_pipeline():
    pipe=Pipeline([
        ('tfidf',TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True, min_df=2)),
        ('clf',LogisticRegression(class_weight="balanced"))

    ])
    return pipe

def top_words(pipeline, n=15):
    """Words with the strongest weights toward each class."""
    vocab = pipeline.named_steps["tfidf"].get_feature_names_out()
    clf = pipeline.named_steps["clf"]
    weights = clf.coef_[0]# positive weights push toward clf.classes_[1]
    order = weights.argsort()
    return {
        clf.classes_[0]: [vocab[i] for i in order[:n]],
        clf.classes_[1]: [vocab[i] for i in order[::-1][:n]],
    }

def train(df):
    global _pipeline
    df['clean_text']=df['text'].apply(clean_text)
    # stratify keeps the urgent/not_urgent ratio the same in both splits
    X_train, X_test, y_train, y_test = train_test_split(
        df["clean_text"], df["label"], test_size=0.2, random_state=42, stratify=df["label"]
    )
    pipeline=build_pipeline()
    pipeline.fit(X_train,y_train)

    # Score on the held-out 20% the model never saw during training.
    y_pred = pipeline.predict(X_test)
    print(f"Test set: {len(y_test)} emails")
    print(classification_report(y_test, y_pred))
    labels = list(pipeline.classes_)
    print(f"Confusion matrix (rows = actual, cols = predicted, order {labels}):")
    print(confusion_matrix(y_test, y_pred, labels=labels))
    for label, words in top_words(pipeline).items():
        print(f"Top words -> {label}: {', '.join(words)}")

    joblib.dump(pipeline,MODEL_PATH)
    _pipeline = None# next predict() loads the new model
    return classification_report(y_test, y_pred, output_dict=True)

def _get_pipeline():
    global _pipeline
    if _pipeline is None:
        _pipeline = joblib.load(MODEL_PATH)
    return _pipeline

def predict(text):
    pipeline=_get_pipeline()
    c=clean_text(text)
    model=pipeline.predict([c])
    confidence=pipeline.predict_proba([c]).max()
    return model,confidence


# The model learned from short texts, so a long email with a footer looks "not
# urgent" to it. Judge an email in pieces about as long as Gmail's preview.
PART_CHARS = 100
MAX_PARTS = 30
# A later part has no subject to go on, so it must be this sure to count as urgent.
LATER_PART_THRESHOLD = 0.7


def split_parts(body):
    """Group whole sentences into parts of up to about PART_CHARS characters."""
    parts = []
    current = ""
    for sentence in re.split(r'(?<=[.!?])\s+|\n+', body):
        # Break up text that has no full stops.
        for piece in re.findall(r'.{1,%d}(?:\s+|$)|\S+' % PART_CHARS, sentence.strip()):
            piece = piece.strip()
            if current and len(current) + 1 + len(piece) > PART_CHARS:
                parts.append(current)
                current = piece
            else:
                current = f"{current} {piece}".strip()
    if current:
        parts.append(current)
    return parts[:MAX_PARTS]


def predict_email(subject, body):
    """Like predict(), for a whole email: returns (label, confidence)."""
    parts = split_parts(body) or [""]
    texts = [clean_text(f"{subject} {parts[0]}")] + [clean_text(part) for part in parts[1:]]
    pipeline = _get_pipeline()
    urgent = list(pipeline.classes_).index("urgent")
    scores = [float(row[urgent]) for row in pipeline.predict_proba(texts)]
    score = scores[0]
    if score < 0.5 and max(scores) >= LATER_PART_THRESHOLD:
        score = max(scores)
    return ("urgent", score) if score >= 0.5 else ("not_urgent", 1 - score)
