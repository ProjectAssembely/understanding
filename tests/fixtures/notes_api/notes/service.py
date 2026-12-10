from .db import Database
from .models import Note


def list_notes(db: Database):
    return [n.to_dict() for n in db.all()]


def add_note(db: Database, text):
    note = Note(text)
    db.insert(note)
    return note.to_dict()
