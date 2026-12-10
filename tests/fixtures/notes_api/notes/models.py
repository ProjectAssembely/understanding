from dataclasses import dataclass


@dataclass
class Note:
    text: str

    def to_dict(self):
        return {"text": self.text}
