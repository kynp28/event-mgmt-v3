import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { Prisma } from "@prisma/client";
import { createApp } from "../src/app";
import { db } from "../src/lib/db";
import { clearDb, createTestUsers, createTestEvent } from "./helpers";

const app = createApp({ loginRateLimit: false, registerRateLimit: false });

function getAuthCookie(userId: string): string[] {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET!);
  return [`token=${token}`];
}

describe("Feature C Follow-ups", () => {
  beforeEach(async () => {
    await clearDb();
  });

  it("T1 fee-cap race: event with 0 fees; fire 25 parallel POSTs, expect exactly 20 x 201, 5 x 400 LIMIT_EXCEEDED, and db count == 20", async () => {
    const { org } = await createTestUsers();
    const event = await createTestEvent(org.id);

    const promises = Array.from({ length: 25 }, (_, i) =>
      request(app)
        .post(`/api/organizer/events/${event.id}/fees`)
        .set("Cookie", getAuthCookie(org.id))
        .send({
          name: `Concurrent Fee ${i + 1}`,
          type: "PER_BOOKING",
          amount: "10.00"
        })
    );

    const responses = await Promise.all(promises);
    const created = responses.filter(r => r.status === 201);
    const limited = responses.filter(r => r.status === 400 && r.body?.error?.code === "LIMIT_EXCEEDED");

    const count = await db.eventFee.count({ where: { eventId: event.id } });

    expect(created).toHaveLength(20);
    expect(limited).toHaveLength(5);
    expect(count).toBe(20);
  });

  it("T2 total overflow: rejects booking when totalAmount exceeds Decimal(12,2) column limit", async () => {
    const sqlModeRes = await db.$queryRaw<Array<{ "@@sql_mode": string }>>`SELECT @@sql_mode`;
    console.log("SQL MODE:", JSON.stringify(sqlModeRes));

    const { org, vendor } = await createTestUsers();
    const event = await createTestEvent(org.id);

    const booth = await db.booth.create({
      data: {
        eventId: event.id,
        code: "MAX-BOOTH",
        price: "9999999999.00",
        status: "AVAILABLE"
      }
    });

    await db.eventFee.create({
      data: {
        eventId: event.id,
        name: "Overflow Fee",
        type: "PER_BOOKING",
        amount: "100.00"
      }
    });

    const res = await request(app)
      .post("/api/vendor/bookings")
      .set("Cookie", getAuthCookie(vendor.id))
      .send({
        eventId: event.id,
        boothIds: [booth.id]
      });

    const bookingCount = await db.booking.count({ where: { eventId: event.id } });
    const paymentCount = await db.payment.count();
    const existingBooking = await db.booking.findFirst({ where: { eventId: event.id } });
    const refreshedBooth = await db.booth.findUnique({ where: { id: booth.id } });

    console.log("T2 ACTUAL RESULT:", {
      status: res.status,
      body: res.body,
      bookingCount,
      paymentCount,
      bookingTotalAmount: existingBooking ? existingBooking.totalAmount.toString() : null,
      boothStatus: refreshedBooth?.status
    });

    expect(res.status).toBe(400);
    expect(res.body?.error?.code).toBe("BAD_REQUEST");
    expect(res.body?.error?.message).toBe("Booking total exceeds the maximum allowed amount");
    expect(bookingCount).toBe(0);
    expect(paymentCount).toBe(0);
    expect(refreshedBooth?.status).toBe("AVAILABLE");
  });

  it("T3 boundary: allows booking when totalAmount is exactly 9999999999.99", async () => {
    const { org, vendor } = await createTestUsers();
    const event = await createTestEvent(org.id);

    const booth = await db.booth.create({
      data: {
        eventId: event.id,
        code: "BOUND-BOOTH",
        price: "9999999899.99",
        status: "AVAILABLE"
      }
    });

    await db.eventFee.create({
      data: {
        eventId: event.id,
        name: "Boundary Fee",
        type: "PER_BOOKING",
        amount: "100.00"
      }
    });

    const res = await request(app)
      .post("/api/vendor/bookings")
      .set("Cookie", getAuthCookie(vendor.id))
      .send({
        eventId: event.id,
        boothIds: [booth.id]
      });

    expect(res.status).toBe(201);
    expect(res.body.totalAmount).toBe("9999999999.99");

    const dbBooking = await db.booking.findUnique({ where: { id: res.body.id } });
    expect(dbBooking?.totalAmount.toString()).toBe("9999999999.99");
  });

  it("T4 no auto-copy: BoothType values are templates and not auto-copied to booths", async () => {
    const { org } = await createTestUsers();
    const event = await createTestEvent(org.id);

    // 1. Create BoothType price "300.00", 3 x 3
    const btRes = await request(app)
      .post(`/api/organizer/events/${event.id}/booth-types`)
      .set("Cookie", getAuthCookie(org.id))
      .send({
        name: "Standard 3x3",
        price: "300.00",
        physicalWidth: "3.00",
        physicalLength: "3.00"
      });
    expect(btRes.status).toBe(201);
    const boothTypeId = btRes.body.id;

    // 2. POST a booth with that boothTypeId, price "350.00" and different width/length
    const createBoothRes = await request(app)
      .post(`/api/organizer/events/${event.id}/booths`)
      .set("Cookie", getAuthCookie(org.id))
      .send({
        code: "NOCOPY-1",
        price: 350,
        physicalWidth: 4,
        physicalLength: 5,
        boothTypeId
      });

    expect(createBoothRes.status).toBe(201);
    const boothId = createBoothRes.body.id;

    // Assert booth keeps its own price 350.00 and its own size in response
    expect(new Prisma.Decimal(createBoothRes.body.price).equals(new Prisma.Decimal("350.00"))).toBe(true);
    expect(new Prisma.Decimal(createBoothRes.body.physicalWidth).equals(new Prisma.Decimal("4.00"))).toBe(true);
    expect(new Prisma.Decimal(createBoothRes.body.physicalLength).equals(new Prisma.Decimal("5.00"))).toBe(true);
    expect(createBoothRes.body.boothTypeId).toBe(boothTypeId);

    // Assert in DB
    const dbBooth = await db.booth.findUnique({ where: { id: boothId } });
    expect(dbBooth).not.toBeNull();
    expect(new Prisma.Decimal(dbBooth!.price).equals(new Prisma.Decimal("350.00"))).toBe(true);
    expect(new Prisma.Decimal(dbBooth!.physicalWidth!).equals(new Prisma.Decimal("4.00"))).toBe(true);
    expect(new Prisma.Decimal(dbBooth!.physicalLength!).equals(new Prisma.Decimal("5.00"))).toBe(true);
    expect(dbBooth!.boothTypeId).toBe(boothTypeId);

    // 3. PUT the booth type price to "400.00": booth price still 350.00
    const updateBtRes = await request(app)
      .put(`/api/organizer/events/${event.id}/booth-types/${boothTypeId}`)
      .set("Cookie", getAuthCookie(org.id))
      .send({
        name: "Standard 3x3",
        price: "400.00",
        physicalWidth: "3.00",
        physicalLength: "3.00"
      });
    expect(updateBtRes.status).toBe(200);

    const dbBoothAfterPut = await db.booth.findUnique({ where: { id: boothId } });
    expect(new Prisma.Decimal(dbBoothAfterPut!.price).equals(new Prisma.Decimal("350.00"))).toBe(true);

    // 4. DELETE the booth type: booth still exists, price 350.00, boothTypeId null
    const delRes = await request(app)
      .delete(`/api/organizer/events/${event.id}/booth-types/${boothTypeId}`)
      .set("Cookie", getAuthCookie(org.id));
    expect(delRes.status).toBe(204);

    const dbBoothAfterDel = await db.booth.findUnique({ where: { id: boothId } });
    expect(dbBoothAfterDel).not.toBeNull();
    expect(new Prisma.Decimal(dbBoothAfterDel!.price).equals(new Prisma.Decimal("350.00"))).toBe(true);
    expect(dbBoothAfterDel!.boothTypeId).toBeNull();
  });
});
