import { Module } from '@nestjs/common';
import { EmailService } from '../notifications/email.service';
import { TutorApplicationMailService } from './tutor-application-mail.service';
import { TutorService } from './tutor.service';
import { TutorController } from './tutor.controller';
import { User } from 'src/users/user.entity';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from 'src/auth/auth.module';
import { Slot } from 'src/slots/entities/slot.entity';
import { Event } from 'src/events/entities/event.entity';
import { Payment } from 'src/payments/entities/payment.entity';
import { Booking } from 'src/student/entities/booking.entity';
import { StudentModule } from 'src/student/student.module';
import { TutorApplication } from 'src/admin/entities/tutor-application.entity';
import { UserEvent } from 'src/events/entities/user-event.entity';
import { ArticlesModule } from 'src/articles/articles.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, Slot, Event, Payment, Booking, TutorApplication, UserEvent]),
    AuthModule,
    StudentModule,
    ArticlesModule,
  ],
  controllers: [TutorController],
  providers: [TutorService, EmailService, TutorApplicationMailService],
  exports: [TutorService],
})
export class TutorModule {}
