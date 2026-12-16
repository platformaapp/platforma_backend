import {
  Body,
  Controller,
  HttpCode,
  Header,
  HttpStatus,
  Post,
  UseGuards,
  Req,
  Patch,
  Param,
  ParseUUIDPipe,
  Delete,
  Get,
  Query,
} from '@nestjs/common';
import { EventsService } from './events.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { CreateEventDto } from './dto/create-event.dto';
import { EventResponseDto } from './dto/event-response.dto';
import type { AuthenticatedRequest } from '../utils/types';
import { toEventResponseDto } from '../utils/helper';
import { UpdateEventDto } from './dto/update-event.dto';
import { RegisterResponseDto } from './dto/register-response.dto';
import { EventDetailResponseDto } from './dto/event-detail-response.dto';
import { CountdownResponseDto } from './dto/countdown-response.dto';
import { CreateVideoRoomDto, VideoRoomResponseDto } from './dto/create-video-room.dto';
import { EventsFeedQueryDto } from './dto/events-feed-query.dto';
import { EventsFeedResponseDto } from './dto/events-feed-response.dto';
import { MyEventsQueryDto } from './dto/my-events-query.dto';
import { MyEventsResponseDto } from './dto/my-events-response.dto';
import { EventWithParticipantsDto } from './dto/event-with-participants.dto';
import { CancelRegistrationResponseDto } from './dto/cancel-registration-response.dto';

@Controller('events')
export class EventsController {
  constructor(private readonly eventsService: EventsService) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() createEventDto: CreateEventDto,
    @Req() req: AuthenticatedRequest
  ): Promise<EventResponseDto> {
    const event = await this.eventsService.createEvent(createEventDto, req.user.sub);
    return toEventResponseDto(event);
  }

  @Get('feed')
  @UseGuards(OptionalJwtAuthGuard)
  async getEventsFeed(
    @Query() query: EventsFeedQueryDto,
    @Req() req?: AuthenticatedRequest
  ): Promise<EventsFeedResponseDto> {
    const userId = req?.user?.sub;
    return await this.eventsService.getEventsFeed(query, userId);
  }

  @Get('my')
  @UseGuards(JwtAuthGuard)
  async getMyEvents(
    @Query() query: MyEventsQueryDto,
    @Req() req: AuthenticatedRequest
  ): Promise<MyEventsResponseDto> {
    return await this.eventsService.getMyEvents(query, req.user.sub);
  }

  @Get('my/:id')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(JwtAuthGuard)
  getAccountEvent(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.eventsService.getEventWithParticipants(id, req.user.sub, true);
  }

  @Post(':id/submit-review')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  submitReview(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.eventsService.changeEventReview(id, req.user.sub, 'submit');
  }

  @Post(':id/withdraw-review')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  withdrawReview(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.eventsService.changeEventReview(id, req.user.sub, 'withdraw');
  }

  @Post(':id/copy')
  @UseGuards(JwtAuthGuard)
  copyEvent(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.eventsService.copyCancelledEvent(id, req.user.sub);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(OptionalJwtAuthGuard)
  async getEventWithParticipants(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<EventWithParticipantsDto> {
    return await this.eventsService.getEventWithParticipants(id, req.user?.sub);
  }

  @Post(':id/cancel')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async cancelRegistration(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<CancelRegistrationResponseDto> {
    return await this.eventsService.cancelRegistration(id, req.user.sub);
  }

  @Delete(':id/registration')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async cancelRegistrationDelete(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<CancelRegistrationResponseDto> {
    return await this.eventsService.cancelRegistration(id, req.user.sub);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateEventDto: UpdateEventDto,
    @Req() req: AuthenticatedRequest
  ): Promise<EventResponseDto> {
    const event = await this.eventsService.updateEvent(id, updateEventDto, req.user.sub);
    return toEventResponseDto(event);
  }

  @Post(':id/register')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async register(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: { payment_method_id?: string }
  ): Promise<RegisterResponseDto> {
    const result = await this.eventsService.registerForEvent(id, req.user.sub, body?.payment_method_id);

    return {
      success: true,
      message: result.paymentError
        ? 'Зарегистрированы, но оплата не прошла. Повторите попытку.'
        : result.confirmationUrl
          ? 'Зарегистрированы. Требуется подтверждение оплаты.'
          : 'Вы успешно записались на событие',
      userEvent: {
        id: result.userEvent.id,
        status: result.userEvent.status,
        payment_status: result.userEvent.paymentStatus,
        created_at: result.userEvent.createdAt.toISOString(),
      },
      payment_required: result.paymentRequired,
      confirmation_url: result.confirmationUrl,
      yookassa_payment_id: result.yookassaPaymentId,
      payment_error: result.paymentError,
    };
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async delete(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<{ success: boolean; message: string }> {
    await this.eventsService.deleteEvent(id, req.user.sub);

    return {
      success: true,
      message: 'Событие отменено',
    };
  }

  @Get(':id/detail')
  @UseGuards(OptionalJwtAuthGuard)
  async findOne(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest): Promise<EventDetailResponseDto> {
    return await this.eventsService.getEventDetails(id, req.user?.sub);
  }

  @Get(':id/countdown')
  @UseGuards(OptionalJwtAuthGuard)
  async getCountdown(@Param('id', ParseUUIDPipe) id: string): Promise<CountdownResponseDto> {
    return await this.eventsService.getEventCountdown(id);
  }

  @Get(':id/join')
  @UseGuards(JwtAuthGuard)
  async joinEvent(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<{ join_url: string }> {
    return await this.eventsService.getEventJoinUrl(id, req.user.sub);
  }

  @Post('video_rooms/create')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async createVideoRoom(
    @Body() createVideoRoomDto: CreateVideoRoomDto,
    @Req() req: AuthenticatedRequest
  ): Promise<VideoRoomResponseDto> {
    return await this.eventsService.createVideoRoom(createVideoRoomDto, req.user.sub);
  }
}
