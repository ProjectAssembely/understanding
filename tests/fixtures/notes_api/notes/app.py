from flask import Flask, jsonify, request

from . import service
from .db import Database


def create_app(db_url):
    app = Flask(__name__)
    db = Database(db_url)

    @app.route("/notes", methods=["GET"])
    def list_notes():
        return jsonify(service.list_notes(db))

    @app.route("/notes", methods=["POST"])
    def add_note():
        body = request.get_json()
        return jsonify(service.add_note(db, body["text"]))

    return app
