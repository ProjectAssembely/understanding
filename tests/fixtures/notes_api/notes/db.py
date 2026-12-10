import sqlite3


class Database:
    def __init__(self, url):
        self.conn = sqlite3.connect(url)
        self.conn.execute("CREATE TABLE IF NOT EXISTS notes (text TEXT)")

    def all(self):
        from .models import Note

        rows = self.conn.execute("SELECT text FROM notes").fetchall()
        return [Note(r[0]) for r in rows]

    def insert(self, note):
        self.conn.execute("INSERT INTO notes VALUES (?)", (note.text,))
        self.conn.commit()
