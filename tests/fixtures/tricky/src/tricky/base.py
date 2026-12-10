class Handler:
    def handle(self, event):
        data = self.parse(event)
        return self.respond(data)

    def parse(self, event):
        return event

    def respond(self, data):
        return data
