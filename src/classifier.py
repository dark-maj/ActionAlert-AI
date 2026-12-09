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
